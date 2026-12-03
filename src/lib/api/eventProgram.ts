import { callFunction } from './client';
export interface PerformerInput {
  eventId: string;
  itemId?: string;
  name: string;
  subtitle: string;
  description: string;
  imageURL: string;
  links: string[];
  published: boolean;
}
export interface ScheduleItemInput {
  eventId: string;
  itemId?: string;
  title: string;
  description: string;
  startTime: string;
  endTime: string;
  stage: string;
  location: string;
  imageURL: string;
  performerIds: string[];
  published: boolean;
}
export const upsertEventPerformer = (input: PerformerInput) => callFunction<PerformerInput, { success: boolean; itemId: string }>('upsertEventPerformer', input);
export const upsertEventScheduleItem = (input: ScheduleItemInput) => callFunction<ScheduleItemInput, { success: boolean; itemId: string }>('upsertEventScheduleItem', input);
export const deleteEventPerformer = (eventId: string, itemId: string) => callFunction('deleteEventPerformer', { eventId, itemId });
export const deleteEventScheduleItem = (eventId: string, itemId: string) => callFunction('deleteEventScheduleItem', { eventId, itemId });
