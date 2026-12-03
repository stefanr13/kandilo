import { callFunction } from './client';

export interface PushDelivery { sent: number; failed: number }

interface ParishNotificationResult { success: boolean; pushDelivery?: PushDelivery }

export async function sendPushNotification(input: {
  churchId: string;
  title: string;
  body: string;
  targetRoles: Array<'member' | 'admin' | 'treasurer' | 'priest'>;
}): Promise<ParishNotificationResult> {
  return callFunction<typeof input, ParishNotificationResult>('sendPushNotification', input);
}
