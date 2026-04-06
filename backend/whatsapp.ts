import {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  WASocket,
  proto,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { firestore } from './db.js';
import { callAI } from './ai.js';
import { Server as SocketIOServer } from 'socket.io';

const logger = pino({ level: 'silent' });

interface SessionManager {
  [key: string]: WASocket;
}

export const sessions: SessionManager = {};

// Ensure uploads directory exists
const uploadsDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

export async function connectToWhatsApp(sessionId: string, io: SocketIOServer) {
  const sessionDir = path.join(process.cwd(), 'sessions', sessionId);
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
  });

  sessions[sessionId] = sock;

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      io.emit('qr', { sessionId, qr });
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      
      console.log(`Connection closed for session ${sessionId}. Status: ${statusCode}. Reconnecting: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        // Add a small delay for stream errors (like 515) to avoid rapid reconnection loops
        const delay = statusCode === 515 ? 5000 : 2000;
        setTimeout(() => connectToWhatsApp(sessionId, io), delay);
      } else {
        // Logged out, clean up
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        await firestore.collection('whatsapp_sessions').doc(sessionId).update({ status: 'disconnected', number: null });
        io.emit('connection_status', { sessionId, status: 'disconnected' });
        delete sessions[sessionId];
      }
    } else if (connection === 'open') {
      console.log(`Opened connection for session ${sessionId}`);
      const number = sock.user?.id.split(':')[0];
      
      // Handle UNIQUE constraint: Clear this number from any other session first
      const otherSessions = await firestore.collection('whatsapp_sessions')
        .where('number', '==', number)
        .get();
      
      const batch = firestore.batch();
      otherSessions.docs.forEach(d => {
        if (d.id !== sessionId) {
          batch.update(d.ref, { number: null });
        }
      });
      
      batch.update(firestore.collection('whatsapp_sessions').doc(sessionId), { status: 'connected', number });
      await batch.commit();

      io.emit('connection_status', { sessionId, status: 'connected', number });
      
      // Check for unreplied messages on connection
      setTimeout(() => checkUnrepliedMessages(sessionId, sock, io), 5000);
    }
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, isLatest }) => {
    console.log(`Syncing history for session ${sessionId}: ${chats.length} chats, ${contacts.length} contacts, ${messages.length} messages`);
    io.emit('sync_status', { sessionId, status: 'syncing', progress: 0, message: 'Syncing contacts...' });
    
    try {
      // Sync contacts
      const contactBatch = firestore.batch();
      for (const contact of contacts) {
        const number = contact.id.split('@')[0];
        let name = contact.name || contact.verifiedName || null;
        
        if (!name) {
          const globalSnapshot = await firestore.collection('contacts')
            .where('jid', '==', contact.id)
            .limit(1)
            .get();
          if (!globalSnapshot.empty) name = globalSnapshot.docs[0].data().name;
        }
        
        const contactRef = firestore.collection('contacts').doc(`${sessionId}_${contact.id}`);
        contactBatch.set(contactRef, {
          session_id: sessionId,
          jid: contact.id,
          name,
          number
        }, { merge: true });
      }
      await contactBatch.commit();

      // Sync chats (conversations)
      io.emit('sync_status', { sessionId, status: 'syncing', progress: 5, message: 'Syncing chats...' });
      const convBatch = firestore.batch();
      for (const chat of chats) {
        if (chat.id === 'status@broadcast') continue;
        const convRef = firestore.collection('conversations').doc(`${sessionId}_${chat.id}`);
        convBatch.set(convRef, {
          session_id: sessionId,
          contact_number: chat.id,
          contact_name: chat.name || null,
          last_message_at: new Date().toISOString()
        }, { merge: true });
      }
      await convBatch.commit();

      // Sync messages/conversations
      io.emit('sync_status', { sessionId, status: 'syncing', progress: 10, message: 'Syncing messages...' });
      
      let processed = 0;
      const total = messages.length;
      
      // Process messages in chunks
      const chunkSize = 50;
      for (let i = 0; i < messages.length; i += chunkSize) {
        const chunk = messages.slice(i, i + chunkSize);
        for (const msg of chunk) {
          if (msg.key.remoteJid === 'status@broadcast') continue;
          if (msg.message) {
            await saveMessage(sessionId, sock, msg, io, false);
          }
          processed++;
        }
        
        const progress = Math.min(10 + Math.round((processed / total) * 90), 99);
        io.emit('sync_status', { sessionId, status: 'syncing', progress, message: `Syncing messages (${processed}/${total})...` });
      }
      
      io.emit('sync_status', { sessionId, status: 'completed', progress: 100 });
    } catch (error) {
      console.error(`Error during history sync for session ${sessionId}:`, error);
      io.emit('sync_status', { sessionId, status: 'error', message: 'Sync failed. Please try again.' });
    }
  });

  sock.ev.on('chats.upsert', async (chats) => {
    const batch = firestore.batch();
    for (const chat of chats) {
      if (chat.id === 'status@broadcast') continue;
      const convRef = firestore.collection('conversations').doc(`${sessionId}_${chat.id}`);
      batch.set(convRef, {
        session_id: sessionId,
        contact_number: chat.id,
        contact_name: chat.name || null,
        last_message_at: new Date().toISOString()
      }, { merge: true });
    }
    await batch.commit();
  });

  sock.ev.on('chats.update', async (updates) => {
    for (const update of updates) {
      if (update.name) {
        await firestore.collection('conversations').doc(`${sessionId}_${update.id}`).update({
          contact_name: update.name
        });
      }
    }
  });

  sock.ev.on('contacts.upsert', async (contacts) => {
    const batch = firestore.batch();
    for (const contact of contacts) {
      const number = contact.id.split('@')[0];
      let name = contact.name || contact.verifiedName || null;
      
      if (!name) {
        const globalSnapshot = await firestore.collection('contacts')
          .where('jid', '==', contact.id)
          .limit(1)
          .get();
        if (!globalSnapshot.empty) name = globalSnapshot.docs[0].data().name;
      }

      const contactRef = firestore.collection('contacts').doc(`${sessionId}_${contact.id}`);
      batch.set(contactRef, {
        session_id: sessionId,
        jid: contact.id,
        name,
        number
      }, { merge: true });

      if (name) {
        const convRef = firestore.collection('conversations').doc(`${sessionId}_${contact.id}`);
        batch.update(convRef, { contact_name: name });
      }
    }
    await batch.commit();
  });

  sock.ev.on('messages.upsert', async (m) => {
    if (m.type === 'notify') {
      for (const msg of m.messages) {
        // Skip status updates
        if (msg.key.remoteJid === 'status@broadcast') continue;

        if (!msg.key.fromMe && msg.message) {
          await handleIncomingMessage(sessionId, sock, msg, io);
        } else if (msg.key.fromMe && msg.message) {
          // If message sent from phone, sync it and emit
          await saveMessage(sessionId, sock, msg, io, true);
        }
      }
    }
  });

  return sock;
}

async function saveMessage(sessionId: string, sock: WASocket, msg: proto.IWebMessageInfo, io: SocketIOServer, shouldEmit: boolean = true) {
  const from = msg.key.remoteJid;
  if (!from || from === 'status@broadcast') return null;

  let text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
  let type = 'text';

  if (msg.message?.imageMessage) {
    type = 'image';
    try {
      let buffer: Buffer | null = null;
      let retries = 3;
      while (retries > 0 && !buffer) {
        try {
          buffer = await downloadMediaMessage(msg as any, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }) as Buffer;
        } catch (e) {
          retries--;
          if (retries === 0) throw e;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      const filename = `media_${Date.now()}.jpg`;
      const filePath = path.join(uploadsDir, filename);
      fs.writeFileSync(filePath, buffer!);
      text = `/uploads/${filename}`;
    } catch (e: any) {
      if (e.message?.includes('Forbidden') || e.message?.includes('fetch stream')) {
        console.warn(`Could not download image (likely expired): ${e.message}`);
      } else {
        console.error('Failed to download image:', e);
      }
      text = '[Image Message]';
    }
  } else if (msg.message?.videoMessage) {
    type = 'video';
    try {
      let buffer: Buffer | null = null;
      let retries = 3;
      while (retries > 0 && !buffer) {
        try {
          buffer = await downloadMediaMessage(msg as any, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }) as Buffer;
        } catch (e) {
          retries--;
          if (retries === 0) throw e;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      const filename = `media_${Date.now()}.mp4`;
      const filePath = path.join(uploadsDir, filename);
      fs.writeFileSync(filePath, buffer!);
      text = `/uploads/${filename}`;
    } catch (e: any) {
      if (e.message?.includes('Forbidden') || e.message?.includes('fetch stream')) {
        console.warn(`Could not download video (likely expired): ${e.message}`);
      } else {
        console.error('Failed to download video:', e);
      }
      text = '[Video Message]';
    }
  } else if (msg.message?.audioMessage) {
    type = 'audio';
    try {
      let buffer: Buffer | null = null;
      let retries = 3;
      while (retries > 0 && !buffer) {
        try {
          buffer = await downloadMediaMessage(msg as any, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }) as Buffer;
        } catch (e) {
          retries--;
          if (retries === 0) throw e;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      const filename = `media_${Date.now()}.mp3`;
      const filePath = path.join(uploadsDir, filename);
      fs.writeFileSync(filePath, buffer!);
      text = `/uploads/${filename}`;
      
      // Auto-transcribe audio
      try {
        const sessionDoc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
        if (sessionDoc.exists) {
          const base64Audio = buffer!.toString('base64');
          const transcription = await callAI(sessionDoc.data()?.user_id, "Transcribe this audio message. Return only the transcription text. If it's empty or noise, return an empty string.", "", {
            inlineData: {
              mimeType: "audio/mpeg",
              data: base64Audio
            }
          });
          if (transcription) {
            (msg as any).transcription = transcription;
          }
        }
      } catch (err) {
        console.error('Auto-transcription failed:', err);
      }
    } catch (e: any) {
      if (e.message?.includes('Forbidden') || e.message?.includes('fetch stream')) {
        console.warn(`Could not download audio (likely expired): ${e.message}`);
      } else {
        console.error('Failed to download audio:', e);
      }
      text = '[Audio Message]';
    }
  } else if (msg.message?.documentMessage) {
    type = 'document';
    try {
      let buffer: Buffer | null = null;
      let retries = 3;
      while (retries > 0 && !buffer) {
        try {
          buffer = await downloadMediaMessage(msg as any, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }) as Buffer;
        } catch (e) {
          retries--;
          if (retries === 0) throw e;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      const filename = msg.message.documentMessage.fileName || `doc_${Date.now()}`;
      const filePath = path.join(uploadsDir, filename);
      fs.writeFileSync(filePath, buffer!);
      text = `/uploads/${filename}`;
    } catch (e: any) {
      if (e.message?.includes('Forbidden') || e.message?.includes('fetch stream')) {
        console.warn(`Could not download document (likely expired): ${e.message}`);
      } else {
        console.error('Failed to download document:', e);
      }
      text = `[Document: ${msg.message.documentMessage.fileName}]`;
    }
  }

  if (!text) return null;

  // Get or create conversation
  const convSnapshot = await firestore.collection('conversations')
    .where('session_id', '==', sessionId)
    .where('contact_number', '==', from)
    .limit(1)
    .get();
  
  // FORCEFUL GLOBAL RETRIEVAL
  const globalContactsSnapshot = await firestore.collection('contacts').where('jid', '==', from).get();
  const globalConvsSnapshot = await firestore.collection('conversations').where('contact_number', '==', from).get();
  
  let contactName = msg.pushName || null;
  let is_saved = 0, is_ordered = 0, is_rated = 0, is_audited = 0, is_autopilot = 1;

  globalContactsSnapshot.docs.forEach(d => { if (d.data().name) contactName = d.data().name; });
  globalConvsSnapshot.docs.forEach(d => {
    const data = d.data();
    if (data.contact_name) contactName = data.contact_name;
    is_saved = Math.max(is_saved, data.is_saved || 0);
    is_ordered = Math.max(is_ordered, data.is_ordered || 0);
    is_rated = Math.max(is_rated, data.is_rated || 0);
    is_audited = Math.max(is_audited, data.is_audited || 0);
    if (data.is_autopilot !== undefined) is_autopilot = Math.min(is_autopilot, data.is_autopilot);
  });

  let conversationId;
  let unread_count = 0;

  if (convSnapshot.empty) {
    unread_count = msg.key.fromMe ? 0 : 1;
    const result = await firestore.collection('conversations').add({
      session_id: sessionId,
      contact_number: from,
      unread_count,
      contact_name: contactName,
      is_saved,
      is_ordered,
      is_rated,
      is_audited,
      is_autopilot,
      last_message_at: new Date(Number(msg.messageTimestamp) * 1000).toISOString()
    });
    conversationId = result.id;
  } else {
    const convDoc = convSnapshot.docs[0];
    conversationId = convDoc.id;
    unread_count = convDoc.data().unread_count || 0;
    
    const updates: any = {};
    if (!convDoc.data().contact_name && contactName) updates.contact_name = contactName;
    updates.is_saved = Math.max(convDoc.data().is_saved || 0, is_saved);
    updates.is_ordered = Math.max(convDoc.data().is_ordered || 0, is_ordered);
    updates.is_rated = Math.max(convDoc.data().is_rated || 0, is_rated);
    updates.is_audited = Math.max(convDoc.data().is_audited || 0, is_audited);
    
    if (!msg.key.fromMe && shouldEmit) {
      updates.unread_count = unread_count + 1;
      unread_count++;
    }
    
    if (Object.keys(updates).length > 0) {
      await convDoc.ref.update(updates);
    }
  }

  // Check if message already exists to avoid duplicates
  const timestamp = new Date(Number(msg.messageTimestamp) * 1000).toISOString();
  const existingSnapshot = await firestore.collection('messages')
    .where('conversation_id', '==', conversationId)
    .where('content', '==', text)
    .where('created_at', '==', timestamp)
    .limit(1)
    .get();

  if (existingSnapshot.empty) {
    const msgResult = await firestore.collection('messages').add({
      conversation_id: conversationId,
      sender: msg.key.fromMe ? 'agent' : 'contact',
      content: text,
      type,
      created_at: timestamp,
      transcription: (msg as any).transcription || null
    });
    
    await firestore.collection('conversations').doc(conversationId).update({
      last_message_at: timestamp
    });

    // Emit event for real-time updates
    if (shouldEmit) {
      const updatedConvDoc = await firestore.collection('conversations').doc(conversationId).get();
      const updatedConv = updatedConvDoc.data();
      io.emit('new_message', {
        id: msgResult.id,
        conversation_id: conversationId,
        session_id: sessionId,
        sender: msg.key.fromMe ? 'agent' : 'contact',
        content: text,
        type,
        created_at: timestamp,
        transcription: (msg as any).transcription || null,
        unread_count: updatedConv?.unread_count,
        contact_name: updatedConv?.contact_name,
        contact_number: updatedConv?.contact_number,
        is_saved: updatedConv?.is_saved,
        is_ordered: updatedConv?.is_ordered,
        is_rated: updatedConv?.is_rated,
        is_audited: updatedConv?.is_audited,
        is_autopilot: updatedConv?.is_autopilot
      });
    }
    return { id: msgResult.id, conversationId, text, type, timestamp };
  }
  return null;
}

async function handleIncomingMessage(sessionId: string, sock: WASocket, msg: proto.IWebMessageInfo, io: SocketIOServer) {
  const from = msg.key.remoteJid;
  if (!from) return;

  console.log(`Received message from ${from} in session ${sessionId}`);
  
  // Save the incoming message
  const savedMsg = await saveMessage(sessionId, sock, msg, io, true);
  if (!savedMsg) return;

  // --- Rule-based Logic ---
  try {
    const sessionDoc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (sessionDoc.exists && sessionDoc.data()?.agent_id) {
      const agentId = sessionDoc.data()?.agent_id;
      const rulesSnapshot = await firestore.collection('agent_rules')
        .where('agent_id', '==', agentId)
        .where('is_active', '==', 1)
        .get();
      
      const rules = rulesSnapshot.docs.map(doc => doc.data());
      
      for (const rule of rules) {
        let triggered = false;
        if (rule.trigger_type === 'url_shared') {
          const urlRegex = /(https?:\/\/[^\s]+)/g;
          triggered = urlRegex.test(savedMsg.text);
        } else if (rule.trigger_type === 'keyword_match') {
          triggered = savedMsg.text.toLowerCase().includes(rule.trigger_value.toLowerCase());
        } else if (rule.trigger_type === 'sender_match') {
          triggered = from === rule.trigger_value;
        }

        if (triggered) {
          console.log(`Rule triggered: ${rule.description}`);
          if (rule.action_type === 'forward_to_group') {
            const targetJid = rule.action_value;
            await sock.sendMessage(targetJid, { text: `[Forwarded by Agent]\nFrom: ${from}\n\n${savedMsg.text}` });
          } else if (rule.action_type === 'reply_with_template') {
            await sock.sendMessage(from, { text: rule.action_value });
          }
        }
      }
    }
  } catch (err) {
    console.error('Error processing rules:', err);
  }

  // Check if autopilot is enabled for this conversation
  const conversationDoc = await firestore.collection('conversations').doc(savedMsg.conversationId).get();
  if (conversationDoc.exists && conversationDoc.data()?.is_autopilot) {
    await processAIResponse(sessionId, sock, { id: conversationDoc.id, ...conversationDoc.data() }, savedMsg.text, io);
  }
}

async function checkUnrepliedMessages(sessionId: string, sock: WASocket, io: SocketIOServer) {
  console.log(`Checking for unreplied messages in session ${sessionId}`);
  try {
    // Find conversations where autopilot is on
    const snapshot = await firestore.collection('conversations')
      .where('session_id', '==', sessionId)
      .where('is_autopilot', '==', 1)
      .get();
    
    const conversations = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];

    for (const conv of conversations) {
      // Get last message
      const msgSnapshot = await firestore.collection('messages')
        .where('conversation_id', '==', conv.id)
        .orderBy('created_at', 'desc')
        .limit(1)
        .get();
      
      if (!msgSnapshot.empty) {
        const lastMsg = msgSnapshot.docs[0].data();
        if (lastMsg.sender === 'contact') {
          await processAIResponse(sessionId, sock, conv, lastMsg.content, io);
          // Small delay between replies
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
    }
  } catch (error) {
    console.error(`Error checking unreplied messages for session ${sessionId}:`, error);
  }
}

async function processAIResponse(sessionId: string, sock: WASocket, conversation: any, userMessage: string, io: SocketIOServer) {
  try {
    const sessionDoc = await firestore.collection('whatsapp_sessions').doc(sessionId).get();
    if (!sessionDoc.exists || !sessionDoc.data()?.user_id) return;
    const session = sessionDoc.data();

    const agentDoc = await firestore.collection('agents').doc(session?.agent_id).get();
    if (!agentDoc.exists) return;
    const agent = agentDoc.data();

    const trainingSnapshot = await firestore.collection('training_files').where('agent_id', '==', agentDoc.id).get();
    const trainingData = trainingSnapshot.docs.map(doc => doc.data().content).join('\n\n');

    const contactName = conversation.contact_name;
    let nameInstruction = "";
    if (!contactName || contactName === conversation.contact_number) {
      nameInstruction = "IMPORTANT: You do not know the user's name yet. Your first priority in this response is to politely ask for their name so you can address them properly in the future. Do not assume any name. If they already provided it in this message, acknowledge it and use it.";
    } else {
      nameInstruction = `The user's name is ${contactName}. Address them by their name naturally in your response to make the conversation feel personal.`;
    }

    const systemInstruction = `
      You are ${agent?.name}, an AI agent with the following personality: ${agent?.personality}.
      Your role is: ${agent?.role}.
      Objective: ${agent?.objective}.
      Tone: ${agent?.tone}.
      Strategy: ${agent?.strategy}.
      
      ${nameInstruction}
      
      Knowledge Base:
      ${agent?.knowledge_base}
      
      Additional Training Data:
      ${trainingData}
      
      Reply to the user in a helpful and natural way. 
      CRITICAL: 
      1. DO NOT repeat the user's message back to them. Start your reply directly.
      2. There should be nothing mentioned in the message that makes it seem like an auto-bot is replying. 
      3. Do not use phrases like "I am an AI", "As a bot", or "Automated response". 
      4. Keep the conversation human-like, organized, and address the user by name if known.
    `;

    const aiResponse = await callAI(session?.user_id, userMessage, systemInstruction);
    
    // Send message via WhatsApp
    await sock.sendMessage(conversation.contact_number, { text: aiResponse });

    // Save to DB
    const timestamp = new Date().toISOString();
    const msgResult = await firestore.collection('messages').add({
      conversation_id: conversation.id,
      sender: 'agent',
      content: aiResponse,
      type: 'text',
      created_at: timestamp
    });
    
    await firestore.collection('conversations').doc(conversation.id).update({
      last_message_at: timestamp
    });

    // Emit to UI
    io.emit('new_message', {
      id: msgResult.id,
      conversation_id: conversation.id,
      session_id: sessionId,
      sender: 'agent',
      content: aiResponse,
      type: 'text',
      created_at: timestamp,
      unread_count: 0,
      contact_name: conversation.contact_name,
      contact_number: conversation.contact_number,
      is_saved: conversation.is_saved,
      is_ordered: conversation.is_ordered,
      is_rated: conversation.is_rated,
      is_audited: conversation.is_audited,
      is_autopilot: conversation.is_autopilot
    });

    console.log(`AI replied to ${conversation.contact_number} in session ${sessionId}`);
  } catch (error: any) {
    console.error(`Error processing AI response for session ${sessionId}:`, error.message);
  }
}

export function getSession(sessionId: string) {
  return sessions[sessionId];
}

export async function syncWhatsAppHistory(sessionId: string, io: SocketIOServer) {
  const sock = sessions[sessionId];
  if (!sock) throw new Error('Session not connected');

  console.log(`Manual sync requested for session ${sessionId}`);
  io.emit('sync_status', { sessionId, status: 'syncing', progress: 0, message: 'Refreshing data...' });

  try {
    const snapshot = await firestore.collection('conversations')
      .where('session_id', '==', sessionId)
      .orderBy('last_message_at', 'desc')
      .limit(10)
      .get();
    
    const conversations = snapshot.docs.map(doc => doc.data());
    
    let processed = 0;
    const total = conversations.length || 1;

    for (const conv of conversations) {
      processed++;
      const progress = Math.round((processed / total) * 100);
      io.emit('sync_status', { sessionId, status: 'syncing', progress, message: `Refreshing chat ${processed}/${total}...` });
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    io.emit('sync_status', { sessionId, status: 'completed', progress: 100 });
  } catch (error) {
    console.error(`Manual sync failed for session ${sessionId}:`, error);
    io.emit('sync_status', { sessionId, status: 'error', message: 'Manual sync failed. Please try again.' });
  }
}
