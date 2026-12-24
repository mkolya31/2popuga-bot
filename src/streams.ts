export class Streams {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(owner);
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(owner, tail);
    try {
      await previous;
      return await work();
    } finally {
      release();
      if (this.tails.get(owner) === tail) this.tails.delete(owner);
    }
  }
}
