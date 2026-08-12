export class LineFrameDecoder {
  private buffered = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = 64 * 1024 * 1024) {}

  push(chunk: Buffer): Buffer[] {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    if (this.buffered.length > this.maxFrameBytes) throw new Error("Incoming frame is too large");
    const frames: Buffer[] = [];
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
