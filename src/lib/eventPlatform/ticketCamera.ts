export function normalizeTicketCode(value: string): string | null {
  const code = value.trim();
  return code.length >= 6 && code.length <= 256 && !/[\u0000-\u001f\u007f]/.test(code) ? code : null;
}

export function cameraErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera access was denied. Allow camera access in device settings or enter the ticket code below.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No usable camera was found. Enter the ticket code below.';
  }
  return 'The camera could not be opened. Close other camera apps and retry, or enter the ticket code below.';
}

/** Captures exactly one QR code. stop() also cancels a pending permission prompt. */
export function startTicketCamera(options: {
  video: HTMLVideoElement;
  onCode: (code: string) => void;
  onError: (message: string) => void;
}): () => void {
  let stopped = false;
  let stream: MediaStream | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    options.video.srcObject = null;
  };

  void (async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera unavailable');
    const { default: decode } = await import('jsqr');
    if (stopped) return;
    const camera = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    if (stopped) {
      camera.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = camera;
    options.video.srcObject = stream;
    await options.video.play();
    if (stopped) return;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Camera rendering unavailable');
    const capture = () => {
      if (stopped) return;
      try {
        const { videoWidth, videoHeight } = options.video;
        if (videoWidth > 0 && videoHeight > 0) {
          // Bound frame decoding work on high-resolution mobile cameras.
          const scale = Math.min(1, 960 / Math.max(videoWidth, videoHeight));
          canvas.width = Math.max(1, Math.round(videoWidth * scale));
          canvas.height = Math.max(1, Math.round(videoHeight * scale));
          context.drawImage(options.video, 0, 0, canvas.width, canvas.height);
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
          const result = decode(pixels.data, canvas.width, canvas.height, { inversionAttempts: 'attemptBoth' });
          if (result) {
            stop();
            const code = normalizeTicketCode(result.data);
            if (code) options.onCode(code);
            else options.onError('This QR code is not a valid ticket code. Scan the ticket QR or enter its manual code.');
            return;
          }
        }
        timer = setTimeout(capture, 150);
      } catch (error) {
        stop();
        options.onError(cameraErrorMessage(error));
      }
    };
    capture();
  })().catch((error) => {
    if (stopped) return;
    stop();
    options.onError(cameraErrorMessage(error));
  });
  return stop;
}
