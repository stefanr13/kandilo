import {
  doc,
  getDoc,
  onSnapshot,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebase/firestore';
import { ChurchSummary, mapChurchSummary } from '../../domain/church';
import { callFunction } from '../api/client';
import { listActiveChurches } from '../api/churches';

export async function listAllChurches(): Promise<ChurchSummary[]> {
  return listActiveChurches();
}

export async function getChurchById(churchId: string): Promise<ChurchSummary | null> {
  const snapshot = await getDoc(doc(db, 'churches', churchId));
  if (!snapshot.exists()) {
    return null;
  }

  return mapChurchSummary(snapshot.id, snapshot.data());
}

/**
 * Subscribes to the public parish profile and calls back with display settings
 * on every change. Returns an unsubscribe function.
 */
export function subscribeToChurch(
  churchId: string,
  onData: (church: ChurchSummary | null) => void,
  onError?: (error: Error) => void
): () => void {
  let active = true;
  let initializing = false;
  const stop = onSnapshot(doc(db, 'churches', churchId, 'public', 'profile'), (snap) => {
    if (snap.exists()) {
      onData(mapChurchSummary(churchId, snap.data()));
    } else if (!initializing) {
      initializing = true;
      void callFunction('initializePublicChurchProfile', { churchId }).catch((error) => {
        if (active) { onData(null); onError?.(error); }
      });
    }
  }, (error) => {
    onData(null);
    if (error.code !== 'permission-denied') onError?.(error);
  });
  return () => { active = false; stop(); };
}

/**
 * Toggles the showSaintDays feature flag on a church document.
 * Allowed by Firestore rules for: priest (via priestMayEditChurchMetadata) and
 * admin (via adminMayEditChurchSettings).
 */
export async function updateChurchShowSaintDays(
  churchId: string,
  value: boolean
): Promise<void> {
  await updateDoc(doc(db, 'churches', churchId), { showSaintDays: value });
}

export async function leaveChurch(uid: string, churchId: string): Promise<void> {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'churches', churchId, 'members', uid));
  batch.delete(doc(db, 'users', uid, 'churchMemberships', churchId));
  await batch.commit();
}
