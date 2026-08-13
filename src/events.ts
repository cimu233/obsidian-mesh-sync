type Listener = (...args: unknown[]) => void;

export class SimpleEventEmitter {
  private readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: (...args: never[]) => void): this {
    const current = this.listeners.get(event) ?? new Set<Listener>();
    current.add(listener as Listener);
    this.listeners.set(event, current);
    return this;
  }

  off(event: string, listener: (...args: never[]) => void): this {
    this.listeners.get(event)?.delete(listener as Listener);
    return this;
  }

  protected emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}
