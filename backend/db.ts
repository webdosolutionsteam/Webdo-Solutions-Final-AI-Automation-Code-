import admin from 'firebase-admin';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../firebase-applet-config.json' assert { type: 'json' };

// Initialize Firebase Admin
if (!admin.apps.length) {
  admin.initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

export const db = getFirestore();
export const auth = getAuth();

// Helper to convert Firestore doc to SQL-like object
const toRow = (doc: admin.firestore.DocumentSnapshot) => {
  if (!doc.exists) return null;
  const data = doc.data();
  return { id: doc.id, ...data };
};

export const initDb = async () => {
  console.log("Firebase initialized. SQL tables are no longer used.");
};

export { db as firestore };
export default db;
