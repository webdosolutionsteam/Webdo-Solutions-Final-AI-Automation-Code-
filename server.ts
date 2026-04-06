import express from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import fs from 'fs';
import { createRequire } from 'module';
import { firestore } from './backend/db.js';

const require = createRequire(import.meta.url);
const pdf = require('pdf-parse');
const mammoth = require('mammoth');
import { callAI, interpretGuidance } from './backend/ai.js';
import { connectToWhatsApp, getSession, syncWhatsAppHistory, sessions } from './backend/whatsapp.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: {
    origin: '*',
  },
});

const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dealism-secure-secret-2026';

// Ensure uploads directory exists
const uploadsDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(uploadsDir));

// Multer setup
const upload = multer({ dest: 'uploads/' });

// Auth Middleware
const authenticateToken = async (req: any, res: any, next: any) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token || token === 'null' || token === 'undefined') {
    console.warn('Authentication failed: No token provided');
    return res.sendStatus(401);
  }

  jwt.verify(token, JWT_SECRET, async (err: any, user: any) => {
    if (err) {
      console.warn('Authentication failed: Invalid token', err.message);
      return res.sendStatus(403);
    }
    
    // Verify user still exists in DB
    const userDoc = await firestore.collection('users').doc(user.id).get();
    if (!userDoc.exists) {
      console.warn('Authentication failed: User no longer exists');
      return res.sendStatus(403);
    }

    req.user = user;
    next();
  });
};

// --- Auth Routes ---
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const snapshot = await firestore.collection('users').where('username', '==', username).limit(1).get();
  
  if (snapshot.empty) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const userDoc = snapshot.docs[0];
  const user = { id: userDoc.id, ...userDoc.data() } as any;

  if (!bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET);
  res.json({ token });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { username, pin, newPassword } = req.body;
  const SECURITY_PIN = '0331244';

  if (pin !== SECURITY_PIN) {
    return res.status(403).json({ error: 'Invalid security pin' });
  }

  const snapshot = await firestore.collection('users').where('username', '==', username).limit(1).get();
  if (snapshot.empty) {
    return res.status(404).json({ error: 'User not found' });
  }

  const userDoc = snapshot.docs[0];
  const hashedPassword = bcrypt.hashSync(newPassword, 10);
  await userDoc.ref.update({ password: hashedPassword });
  
  res.json({ success: true, message: 'Password reset successfully' });
});

// --- Settings Routes ---
const validateApiKey = async (provider: string, apiKey: string) => {
  if (!apiKey) return { isValid: false, credits: 0 };
  // Mock validation logic - in a real app, this would call the provider's API
  // to verify the key and get usage/credits.
  // For demonstration, we'll return a random credit amount between 5 and 50.
  return {
    isValid: apiKey.length > 10,
    credits: Math.floor(Math.random() * 45) + 5
  };
};

app.get('/api/settings', authenticateToken, async (req: any, res) => {
  try {
    const snapshot = await firestore.collection('settings').where('user_id', '==', req.user.id).get();
    const settings = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(settings);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

app.post('/api/settings', authenticateToken, async (req: any, res) => {
  const { provider, api_key, base_url, model } = req.body;
  
  if (!provider || !api_key) {
    return res.status(400).json({ error: 'Provider and API key are required' });
  }

  try {
    const validation = await validateApiKey(provider, api_key);
    
    if (!validation.isValid) {
      return res.status(400).json({ error: 'Invalid API key format' });
    }

    const snapshot = await firestore.collection('settings')
      .where('user_id', '==', req.user.id)
      .where('provider', '==', provider)
      .limit(1)
      .get();

    if (!snapshot.empty) {
      await snapshot.docs[0].ref.update({
        api_key,
        base_url: base_url || null,
        model: model || null,
        is_active: 1,
        status: 'active',
        credits_remaining: validation.credits
      });
    } else {
      await firestore.collection('settings').add({
        user_id: req.user.id,
        provider,
        api_key,
        base_url: base_url || null,
        model: model || null,
        credits_remaining: validation.credits,
        is_active: 1,
        status: 'active',
        created_at: new Date().toISOString()
      });
    }
    
    res.json({ 
      success: true, 
      message: 'API connected successfully',
      credits: validation.credits
    });
  } catch (error: any) {
    console.error('Failed to save settings:', error);
    res.status(500).json({ error: `Failed to save settings: ${error.message}` });
  }
});

app.post('/api/settings/refresh', authenticateToken, async (req: any, res) => {
  try {
    const snapshot = await firestore.collection('settings').where('user_id', '==', req.user.id).get();
    const settings = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];
    
    for (const setting of settings) {
      const validation = await validateApiKey(setting.provider, setting.api_key);
      await firestore.collection('settings').doc(setting.id).update({
        credits_remaining: validation.credits,
        status: validation.isValid ? 'active' : 'error'
      });
    }
    
    const updatedSnapshot = await firestore.collection('settings').where('user_id', '==', req.user.id).get();
    const updatedSettings = updatedSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(updatedSettings);
  } catch (error) {
    res.status(500).json({ error: 'Failed to refresh settings' });
  }
});

app.delete('/api/settings/:provider', authenticateToken, async (req: any, res) => {
  try {
    const snapshot = await firestore.collection('settings')
      .where('user_id', '==', req.user.id)
      .where('provider', '==', req.params.provider)
      .get();
    
    const batch = firestore.batch();
    snapshot.docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete setting' });
  }
});

// --- Agent Routes ---
app.post('/api/agents/:id/guide', authenticateToken, async (req: any, res) => {
  const agentId = req.params.id;
  const { message } = req.body;
  
  try {
    // Fetch contacts for context
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('user_id', '==', req.user.id).get();
    const sessionIds = sessionsSnapshot.docs.map(doc => doc.id);
    
    let contacts: any[] = [];
    if (sessionIds.length > 0) {
      const contactsSnapshot = await firestore.collection('contacts').where('session_id', 'in', sessionIds).get();
      contacts = contactsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    }
    
    const response = await interpretGuidance(req.user.id, parseInt(agentId), message, contacts, getSession, io);
    res.json({ response });
  } catch (error: any) {
    console.error('Guidance failed:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/agents/:id/rules', authenticateToken, async (req, res) => {
  try {
    const snapshot = await firestore.collection('agent_rules')
      .where('agent_id', '==', req.params.id)
      .orderBy('created_at', 'desc')
      .get();
    const rules = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(rules);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch rules' });
  }
});

app.delete('/api/agents/:agentId/rules/:ruleId', authenticateToken, async (req, res) => {
  try {
    await firestore.collection('agent_rules').doc(req.params.ruleId).delete();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete rule' });
  }
});

app.get('/api/agents', authenticateToken, async (req: any, res) => {
  try {
    const snapshot = await firestore.collection('agents').where('user_id', '==', req.user.id).get();
    const agents = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(agents);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
});

app.post('/api/agents', authenticateToken, async (req: any, res) => {
  const { name, personality, role, knowledge_base, brand_company, product_service, objective, tone, playbook, others, avatar, strategy } = req.body;
  try {
    const result = await firestore.collection('agents').add({
      user_id: req.user.id,
      name,
      personality,
      role,
      knowledge_base,
      brand_company,
      product_service,
      objective,
      tone,
      playbook,
      others,
      avatar,
      strategy,
      is_active: 1,
      created_at: new Date().toISOString()
    });
    res.json({ id: result.id });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create agent' });
  }
});

app.put('/api/agents/:id', authenticateToken, async (req, res) => {
  const { name, personality, role, knowledge_base, brand_company, product_service, objective, tone, playbook, others, avatar, is_active, strategy } = req.body;
  try {
    await firestore.collection('agents').doc(req.params.id).update({
      name,
      personality,
      role,
      knowledge_base,
      brand_company,
      product_service,
      objective,
      tone,
      playbook,
      others,
      avatar,
      is_active: is_active ? 1 : 0,
      strategy
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update agent' });
  }
});

app.post('/api/agents/bulk-delete', authenticateToken, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No IDs provided' });

  try {
    for (const agentId of ids) {
      const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('agent_id', '==', agentId).get();
      
      for (const sessionDoc of sessionsSnapshot.docs) {
        const sessionId = sessionDoc.id;
        const sock = getSession(sessionId);
        
        if (sock) {
          try {
            await sock.logout();
            delete sessions[sessionId];
          } catch (e) {
            console.warn(`Logout failed for session ${sessionId}`);
          }
        }

        const sessionDir = path.join(process.cwd(), 'sessions', sessionId);
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        
        // Delete session and its sub-data
        const batch = firestore.batch();
        batch.delete(sessionDoc.ref);
        const convs = await firestore.collection('conversations').where('session_id', '==', sessionId).get();
        convs.docs.forEach(doc => batch.delete(doc.ref));
        const contacts = await firestore.collection('contacts').where('session_id', '==', sessionId).get();
        contacts.docs.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
      }

      await firestore.collection('agents').doc(agentId).delete();
      // Rules and training files should also be deleted
      const rules = await firestore.collection('agent_rules').where('agent_id', '==', agentId).get();
      const files = await firestore.collection('training_files').where('agent_id', '==', agentId).get();
      const batch = firestore.batch();
      rules.docs.forEach(doc => batch.delete(doc.ref));
      files.docs.forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to bulk delete agents' });
  }
});

app.delete('/api/agents/:id', authenticateToken, async (req, res) => {
  const agentId = req.params.id;
  try {
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('agent_id', '==', agentId).get();
    for (const sessionDoc of sessionsSnapshot.docs) {
      const sessionId = sessionDoc.id;
      const sock = getSession(sessionId);
      if (sock) {
        try { await sock.logout(); delete sessions[sessionId]; } catch (e) {}
      }
      const sessionDir = path.join(process.cwd(), 'sessions', sessionId);
      if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
      
      const batch = firestore.batch();
      batch.delete(sessionDoc.ref);
      const convs = await firestore.collection('conversations').where('session_id', '==', sessionId).get();
      convs.docs.forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }
    await firestore.collection('agents').doc(agentId).delete();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete agent' });
  }
});

app.post('/api/agents/:id/avatar', authenticateToken, upload.single('avatar'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const avatarUrl = `/uploads/${req.file.filename}`;
  await firestore.collection('agents').doc(req.params.id).update({ avatar: avatarUrl });
  res.json({ avatarUrl });
});

app.post('/api/messages/:id/transcription', authenticateToken, async (req, res) => {
  const { transcription } = req.body;
  await firestore.collection('messages').doc(req.params.id).update({ transcription });
  res.json({ success: true });
});

// Serve uploads statically
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

// --- Agent Training Routes ---
app.get('/api/agents/:id/training-files', authenticateToken, async (req, res) => {
  try {
    const snapshot = await firestore.collection('training_files').where('agent_id', '==', req.params.id).get();
    const files = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(files);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch training files' });
  }
});

app.post('/api/agents/:id/train-file', authenticateToken, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  let content = '';
  const fileExtension = path.extname(req.file.originalname).toLowerCase();

  try {
    if (fileExtension === '.pdf') {
      const dataBuffer = fs.readFileSync(req.file.path);
      const data = await pdf(dataBuffer);
      content = data.text;
    } else if (fileExtension === '.docx') {
      const result = await mammoth.extractRawText({ path: req.file.path });
      content = result.value;
    } else {
      content = fs.readFileSync(req.file.path, 'utf-8');
    }

    await firestore.collection('training_files').add({
      agent_id: req.params.id,
      filename: req.file.filename,
      original_name: req.file.originalname,
      content,
      created_at: new Date().toISOString()
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Training file processing error:', error);
    res.status(500).json({ error: 'Failed to process file' });
  }
});

app.post('/api/agents/:id/train-history', authenticateToken, async (req: any, res) => {
  try {
    // Extract knowledge from past conversations for this agent's sessions
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('agent_id', '==', req.params.id).get();
    const sessionIds = sessionsSnapshot.docs.map(doc => doc.id);

    if (sessionIds.length === 0) return res.json({ success: true, message: 'No sessions found' });

    // Fetch conversations for these sessions
    const convsSnapshot = await firestore.collection('conversations').where('session_id', 'in', sessionIds).get();
    const convIds = convsSnapshot.docs.map(doc => doc.id);

    if (convIds.length === 0) return res.json({ success: true, message: 'No conversations found' });

    // Fetch messages for these conversations
    const messagesSnapshot = await firestore.collection('messages')
      .where('conversation_id', 'in', convIds)
      .orderBy('created_at', 'desc')
      .limit(100)
      .get();

    const messages = messagesSnapshot.docs.map(doc => doc.data());
    const historyContent = messages.map(m => m.content).join('\n');
    
    // Save as a special training file
    await firestore.collection('training_files').add({
      agent_id: req.params.id,
      filename: `history_${Date.now()}.txt`,
      original_name: 'Chat History Training',
      content: historyContent,
      created_at: new Date().toISOString()
    });

    res.json({ success: true });
  } catch (error) {
    console.error('History training failed:', error);
    res.status(500).json({ error: 'Failed to train from history' });
  }
});

app.delete('/api/agents/:agentId/training-files/:fileId', authenticateToken, async (req, res) => {
  try {
    const doc = await firestore.collection('training_files').doc(req.params.fileId).get();
    if (doc.exists) {
      const fileData = doc.data();
      const filePath = path.join(process.cwd(), 'uploads', fileData?.filename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      await doc.ref.delete();
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete training file' });
  }
});

// --- WhatsApp Routes ---
app.get('/api/whatsapp/sessions', authenticateToken, async (req: any, res) => {
  try {
    const snapshot = await firestore.collection('whatsapp_sessions').where('user_id', '==', req.user.id).get();
    const sessions = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(sessions);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch sessions' });
  }
});

app.post('/api/whatsapp/sessions', authenticateToken, async (req: any, res) => {
  const { agent_id, name } = req.body;
  try {
    const result = await firestore.collection('whatsapp_sessions').add({
      user_id: req.user.id,
      agent_id,
      name,
      status: 'disconnected',
      created_at: new Date().toISOString()
    });
    res.json({ id: result.id });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create session' });
  }
});

app.post('/api/whatsapp/sessions/bulk-delete', authenticateToken, async (req: any, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No IDs provided' });

  try {
    for (const sessionId of ids) {
      const sid = sessionId.toString();
      const doc = await firestore.collection('whatsapp_sessions').doc(sid).get();
      if (!doc.exists || doc.data()?.user_id !== req.user.id) continue;

      const sock = getSession(sid);
      if (sock) {
        try { await sock.logout(); delete sessions[sid]; } catch (e) {}
      }

      const sessionDir = path.join(process.cwd(), 'sessions', sid);
      if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });

      const batch = firestore.batch();
      batch.delete(doc.ref);
      const convs = await firestore.collection('conversations').where('session_id', '==', sid).get();
      convs.docs.forEach(d => batch.delete(d.ref));
      const contacts = await firestore.collection('contacts').where('session_id', '==', sid).get();
      contacts.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to bulk delete sessions' });
  }
});

app.delete('/api/whatsapp/sessions/:id', authenticateToken, async (req: any, res) => {
  const sessionId = req.params.id;
  try {
    const doc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (!doc.exists || doc.data()?.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const sock = getSession(sessionId);
    if (sock) {
      try { await sock.logout(); delete sessions[sessionId]; } catch (e) {}
    }
    
    const sessionDir = path.join(process.cwd(), 'sessions', sessionId);
    if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
    
    const batch = firestore.batch();
    batch.delete(doc.ref);
    const convs = await firestore.collection('conversations').where('session_id', '==', sessionId).get();
    convs.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete session' });
  }
});

app.post('/api/whatsapp/sessions/:id/sync', authenticateToken, async (req: any, res) => {
  const sessionId = req.params.id;
  try {
    // Verify ownership
    const doc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (!doc.exists || doc.data()?.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // This is an async operation that emits progress via socket
    syncWhatsAppHistory(sessionId, io).catch(err => console.error('Background sync failed:', err));
    res.json({ success: true, message: 'Sync started' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/whatsapp/sessions/:id/connect', authenticateToken, async (req: any, res) => {
  const sessionId = req.params.id;
  try {
    // Verify ownership
    const doc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (!doc.exists || doc.data()?.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Session not found' });
    }

    await connectToWhatsApp(sessionId, io);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to connect' });
  }
});

app.post('/api/whatsapp/sessions/:id/disconnect', authenticateToken, async (req: any, res) => {
  const sessionId = req.params.id;
  
  try {
    // Verify ownership
    const doc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (!doc.exists || doc.data()?.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const sock = getSession(sessionId);
    const sessionDir = path.join(process.cwd(), 'sessions', sessionId);

    if (sock) {
      try {
        await sock.logout();
        delete sessions[sessionId];
      } catch (e) {
        console.warn(`Logout failed for session ${sessionId}, forcing close:`, e);
        try { sock.end(undefined); } catch (e2) {}
      }
    }
    
    // Even if sock is not found or logout fails, we clean up locally
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
    
    // Remove all conversations and messages for this session
    const batch = firestore.batch();
    const convs = await firestore.collection('conversations').where('session_id', '==', sessionId).get();
    convs.docs.forEach(d => batch.delete(d.ref));
    const contacts = await firestore.collection('contacts').where('session_id', '==', sessionId).get();
    contacts.docs.forEach(d => batch.delete(d.ref));
    
    batch.update(doc.ref, { status: 'disconnected', number: null });
    await batch.commit();

    io.emit('connection_status', { sessionId, status: 'disconnected' });
    io.emit('session_disconnected', { sessionId }); // New event for UI to clear chats
    
    res.json({ success: true });
  } catch (error) {
    console.error(`Failed to disconnect session ${sessionId}:`, error);
    // Force cleanup on error
    const sessionDir = path.join(process.cwd(), 'sessions', sessionId);
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
    
    const doc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (doc.exists) {
      await doc.ref.update({ status: 'disconnected', number: null });
    }
    
    res.json({ success: true, message: 'Disconnected with forced cleanup' });
  }
});

app.get('/api/agents/session/:sessionId', authenticateToken, async (req, res) => {
  try {
    const sessionDoc = await firestore.collection('whatsapp_sessions').doc(req.params.sessionId).get();
    if (!sessionDoc.exists || !sessionDoc.data()?.agent_id) {
      return res.status(404).json({ error: 'Session or agent not found' });
    }

    const agentId = sessionDoc.data()?.agent_id;
    const agentDoc = await firestore.collection('agents').doc(agentId).get();
    if (!agentDoc.exists) return res.status(404).json({ error: 'Agent not found' });

    const agent = { id: agentDoc.id, ...agentDoc.data() };

    // Also fetch training files
    const trainingSnapshot = await firestore.collection('training_files').where('agent_id', '==', agentId).get();
    const trainingData = trainingSnapshot.docs.map(doc => doc.data().content).join('\n\n');

    res.json({ ...agent, trainingData });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch agent session data' });
  }
});

// --- WhatsApp Contact Routes ---
app.get('/api/whatsapp/contacts', authenticateToken, async (req: any, res) => {
  try {
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('user_id', '==', req.user.id).get();
    const sessionIds = sessionsSnapshot.docs.map(doc => doc.id);
    
    if (sessionIds.length === 0) return res.json([]);

    const contactsSnapshot = await firestore.collection('contacts').where('session_id', 'in', sessionIds).get();
    const contacts = contactsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(contacts);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch contacts' });
  }
});

// --- Conversation Routes ---
app.get('/api/conversations', authenticateToken, async (req: any, res) => {
  try {
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('user_id', '==', req.user.id).get();
    const sessionIds = sessionsSnapshot.docs.map(doc => doc.id);
    
    if (sessionIds.length === 0) return res.json([]);

    const snapshot = await firestore.collection('conversations')
      .where('session_id', 'in', sessionIds)
      .orderBy('last_message_at', 'desc')
      .get();
    
    const conversations = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(conversations);
  } catch (error) {
    console.error('Fetch conversations failed:', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

app.get('/api/conversations/:id/messages', authenticateToken, async (req, res) => {
  try {
    const snapshot = await firestore.collection('messages')
      .where('conversation_id', '==', req.params.id)
      .orderBy('created_at', 'asc')
      .get();
    
    const messages = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    
    // Reset unread count
    await firestore.collection('conversations').doc(req.params.id).update({ unread_count: 0 });
    io.emit('unread_reset', { conversationId: req.params.id });
    
    res.json(messages);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

app.put('/api/conversations/:id/flags', authenticateToken, async (req, res) => {
  const { is_saved, is_ordered, is_rated, is_audited, is_autopilot } = req.body;
  const updates: any = {};

  if (is_saved !== undefined) updates.is_saved = is_saved ? 1 : 0;
  if (is_ordered !== undefined) updates.is_ordered = is_ordered ? 1 : 0;
  if (is_rated !== undefined) updates.is_rated = is_rated ? 1 : 0;
  if (is_audited !== undefined) updates.is_audited = is_audited ? 1 : 0;
  if (is_autopilot !== undefined) updates.is_autopilot = is_autopilot ? 1 : 0;

  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No flags provided' });

  try {
    await firestore.collection('conversations').doc(req.params.id).update(updates);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update flags' });
  }
});

// --- Background Reminder Job ---
async function checkReminders() {
  console.log('Running background reminder check...');
  try {
    // Query conversations that need a reminder
    const snapshot = await firestore.collection('conversations')
      .where('is_saved', '==', 0)
      .where('is_rated', '==', 1)
      .where('is_autopilot', '==', 1)
      .get();
    
    const conversations = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];

    console.log(`Found ${conversations.length} potential conversations needing reminders`);

    for (const conv of conversations) {
      if (conv.is_ordered !== 1 && conv.is_audited !== 1) continue;
      if (conv.contact_name && conv.contact_name.toLowerCase().includes('client')) continue;

      // Check last_message_at (3 days ago)
      const lastMsgAt = new Date(conv.last_message_at);
      const threeDaysAgo = new Date();
      threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
      
      if (lastMsgAt > threeDaysAgo) continue;

      // Check last_reminder_sent_at
      if (conv.last_reminder_sent_at) {
        const lastReminderAt = new Date(conv.last_reminder_sent_at);
        if (lastReminderAt > threeDaysAgo) continue;
      }

      const sessionDoc = await firestore.collection('whatsapp_sessions').doc(conv.session_id).get();
      if (!sessionDoc.exists || sessionDoc.data()?.status !== 'connected') continue;

      const sock = getSession(conv.session_id);
      if (!sock) continue;

      const reminderText = "Hi! We noticed it's been a few days since our last chat. What are your thoughts on our website? Also, which service are you interested in and when do you plan to avail it? We'd love to help you further!";
      
      try {
        await sock.sendMessage(conv.contact_number, { text: reminderText });
        
        // Save reminder to DB
        await firestore.collection('messages').add({
          conversation_id: conv.id,
          sender: 'agent',
          content: reminderText,
          type: 'text',
          created_at: new Date().toISOString()
        });
        
        await firestore.collection('conversations').doc(conv.id).update({
          last_message_at: new Date().toISOString(),
          last_reminder_sent_at: new Date().toISOString()
        });

        console.log(`Sent reminder to ${conv.contact_number}`);
        
        // Emit to UI
        io.emit('new_message', {
          conversation_id: conv.id,
          sender: 'agent',
          content: reminderText,
          type: 'text',
          created_at: new Date().toISOString()
        });

        // Small delay between reminders to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 5000));
      } catch (error) {
        console.error(`Failed to send reminder to ${conv.contact_number}:`, error);
      }
    }
  } catch (error) {
    console.error('Error in checkReminders job:', error);
  }
}

// Run every hour
setInterval(checkReminders, 60 * 60 * 1000);
// Also run once on startup after a short delay
setTimeout(checkReminders, 30000);

app.post('/api/whatsapp/send', authenticateToken, upload.single('file'), async (req, res) => {
  const { sessionId, jid, text, type } = req.body;
  const sock = getSession(sessionId);

  if (!sock) {
    return res.status(404).json({ error: 'Session not found or not connected' });
  }

  try {
    let messageOptions: any = {};
    if (type === 'text') {
      messageOptions = { text };
    } else if (req.file) {
      const buffer = fs.readFileSync(req.file.path);
      if (type === 'image') {
        messageOptions = { image: buffer, caption: text };
      } else if (type === 'video') {
        messageOptions = { video: buffer, caption: text };
      } else if (type === 'audio') {
        messageOptions = { audio: buffer, mimetype: req.file.mimetype };
      } else if (type === 'document') {
        messageOptions = { document: buffer, mimetype: req.file.mimetype, fileName: req.file.originalname };
      }
      // Clean up uploaded file
      fs.unlinkSync(req.file.path);
    }

    const result = await sock.sendMessage(jid, messageOptions);
    
    // Save to DB
    const convSnapshot = await firestore.collection('conversations')
      .where('session_id', '==', sessionId)
      .where('contact_number', '==', jid)
      .limit(1)
      .get();
    
    let conversationId;
    if (convSnapshot.empty) {
      const convResult = await firestore.collection('conversations').add({
        session_id: sessionId,
        contact_number: jid,
        last_message_at: new Date().toISOString()
      });
      conversationId = convResult.id;
    } else {
      conversationId = convSnapshot.docs[0].id;
    }
    
    const msgResult = await firestore.collection('messages').add({
      conversation_id: conversationId,
      sender: 'agent',
      content: text || `[${type}]`,
      type,
      created_at: new Date().toISOString()
    });
    
    await firestore.collection('conversations').doc(conversationId).update({
      last_message_at: new Date().toISOString()
    });

    // Emit event for real-time updates
    io.emit('new_message', {
      id: msgResult.id,
      conversation_id: conversationId,
      sender: 'agent',
      content: text || `[${type}]`,
      type,
      created_at: new Date().toISOString()
    });

    res.json({ success: true, result });
  } catch (error) {
    console.error('Failed to send message:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// --- Bulk Messaging Routes ---
app.post('/api/bulk/campaigns', authenticateToken, async (req, res) => {
  const { name, message, recipients } = req.body;
  try {
    const result = await firestore.collection('bulk_campaigns').add({
      name,
      message,
      status: 'pending',
      created_at: new Date().toISOString()
    });
    const campaignId = result.id;

    for (const number of recipients) {
      await firestore.collection('bulk_recipients').add({
        campaign_id: campaignId,
        number,
        status: 'pending'
      });
    }

    // Start background processing
    processBulkCampaign(campaignId);

    res.json({ id: campaignId });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create campaign' });
  }
});

async function processBulkCampaign(campaignId: string) {
  try {
    const campaignDoc = await firestore.collection('bulk_campaigns').doc(campaignId).get();
    if (!campaignDoc.exists) return;
    const campaign = campaignDoc.data();

    const recipientsSnapshot = await firestore.collection('bulk_recipients')
      .where('campaign_id', '==', campaignId)
      .where('status', '==', 'pending')
      .get();
    
    const recipients = recipientsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];
    
    // Get first available connected session
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('status', '==', 'connected').limit(1).get();
    if (sessionsSnapshot.empty) {
      console.error('No connected WhatsApp session for bulk campaign');
      await firestore.collection('bulk_campaigns').doc(campaignId).update({ status: 'failed' });
      return;
    }

    const sessionId = sessionsSnapshot.docs[0].id;
    const sock = getSession(sessionId);
    if (!sock) return;

    await firestore.collection('bulk_campaigns').doc(campaignId).update({ status: 'processing' });

    for (const recipient of recipients) {
      try {
        const jid = `${recipient.number}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: campaign?.message });
        await firestore.collection('bulk_recipients').doc(recipient.id).update({ status: 'sent' });
        
        // Random delay between 10-30 seconds to mimic human behavior
        const delay = Math.floor(Math.random() * 20000) + 10000;
        await new Promise(resolve => setTimeout(resolve, delay));
      } catch (error) {
        console.error(`Failed to send bulk message to ${recipient.number}:`, error);
        await firestore.collection('bulk_recipients').doc(recipient.id).update({ status: 'failed' });
      }
    }

    await firestore.collection('bulk_campaigns').doc(campaignId).update({ status: 'completed' });
  } catch (error) {
    console.error('Bulk campaign processing failed:', error);
  }
}

// --- Vite Middleware ---
if (process.env.NODE_ENV !== 'production') {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'spa',
  });
  app.use(vite.middlewares);
} else {
  const distPath = path.join(process.cwd(), 'dist');
  app.use(express.static(distPath));
  app.get('*', (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// Initialize Firestore (ensure users exist)
const usersSnapshot = await firestore.collection('users').limit(1).get();
if (usersSnapshot.empty) {
  console.log('Creating default user...');
  const hashedPassword = bcrypt.hashSync('admin123', 10);
  await firestore.collection('users').add({
    username: 'admin',
    password: hashedPassword,
    created_at: new Date().toISOString()
  });
}

httpServer.listen(PORT, '0.0.0.0', async () => {
  console.log(`Server is listening on 0.0.0.0:${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV}`);
  
  // Reconnect previously connected sessions on startup
  try {
    const sessionsSnapshot = await firestore.collection('whatsapp_sessions').where('status', '==', 'connected').get();
    console.log(`Found ${sessionsSnapshot.size} sessions to reconnect on startup`);
    for (const sessionDoc of sessionsSnapshot.docs) {
      console.log(`Attempting to reconnect session ${sessionDoc.id}...`);
      connectToWhatsApp(sessionDoc.id, io).catch(err => {
        console.error(`Failed to reconnect session ${sessionDoc.id}:`, err);
      });
    }
  } catch (error) {
    console.error('Error during session reconnection startup:', error);
  }
});
