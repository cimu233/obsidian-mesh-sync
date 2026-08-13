export class LineFrameDecoder {
  private buffered = new Uint8Array();

  constructor(private readonly maxFrameBytes = 64 * 1024 * 1024) {}

  push(chunk: Uint8Array): Uint8Array[] {
    const combined = new Uint8Array(this.buffered.length + chunk.length);
    combined.set(this.buffered);
    combined.set(chunk, this.buffered.length);
    this.buffered = combined;
    if (this.buffered.length > this.maxFrameBytes) throw new Error("Incoming frame is too large");
    const frames: Uint8Array[] = [];
    let newline = this.buffered.indexOf(10);
    while (newline >= 0) {
      const frame = this.buffered.subarray(0, newline);
      this.buffered = this.buffered.subarray(newline + 1);
      if (frame.length > 0) frames.push(frame);
      newline = this.buffered.indexOf(10);
    }
    return frames;
  }
}
