import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const decode = vi.hoisted(() => vi.fn());
vi.mock('jsqr', () => ({ default: decode }));
import { cameraErrorMessage, normalizeTicketCode, startTicketCamera } from './ticketCamera';

const stopTrack = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }] };
const getUserMedia = vi.fn();
const onCode = vi.fn();
const onError = vi.fn();
let video: HTMLVideoElement;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetAllMocks();
  getUserMedia.mockResolvedValue(stream);
  video = { play: vi.fn().mockResolvedValue(undefined), srcObject: null, videoWidth: 1280, videoHeight: 720 } as unknown as HTMLVideoElement;
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(4) }) }) }) });
});
afterEach(() => vi.unstubAllGlobals());

describe('ticket camera lifecycle', () => {
  it('captures only once and releases the camera before invoking validation', async () => {
    decode.mockReturnValue({ data: '  secure-ticket-code  ' });
    onCode.mockImplementation(() => expect(stopTrack).toHaveBeenCalledOnce());
    const stop = startTicketCamera({ video, onCode, onError });
    await settle(); await settle();
    expect(onCode).toHaveBeenCalledExactlyOnceWith('secure-ticket-code');
    expect(decode).toHaveBeenCalledOnce();
    expect(video.srcObject).toBe(null);
    expect(onError).not.toHaveBeenCalled();
    stop();
  });

  it('releases a stream granted after the scanner was closed without validating', async () => {
    let grant!: (value: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => { grant = resolve; }));
    const stop = startTicketCamera({ video, onCode, onError });
    await settle();
    stop();
    grant(stream);
    await settle();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(video.play).not.toHaveBeenCalled();
    expect(onCode).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('rejects oversized QR contents before sending them to the server', async () => {
    decode.mockReturnValue({ data: 'a'.repeat(257) });
    startTicketCamera({ video, onCode, onError });
    await settle();
    expect(onCode).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('not a valid ticket'));
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it('offers manual entry after permission denial', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('Denied'), { name: 'NotAllowedError' }));
    startTicketCamera({ video, onCode, onError });
    await settle();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('enter the ticket code'));
    expect(onCode).not.toHaveBeenCalled();
  });

  it('releases the stream if video playback fails', async () => {
    video.play = vi.fn().mockRejectedValue(new Error('Playback failed'));
    startTicketCamera({ video, onCode, onError });
    await settle();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });
});

it('bounds and normalizes manual codes without accepting control characters', () => {
  expect(normalizeTicketCode('  TICKET-123  ')).toBe('TICKET-123');
  expect(normalizeTicketCode('short')).toBe(null);
  expect(normalizeTicketCode('ticket\u0000code')).toBe(null);
  expect(normalizeTicketCode('a'.repeat(256))).toHaveLength(256);
  expect(cameraErrorMessage(Object.assign(new Error(), { name: 'NotFoundError' }))).toContain('No usable camera');
});
