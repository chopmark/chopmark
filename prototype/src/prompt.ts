// Terminal questions, including hidden input for secrets.

export interface Io {
  out(line: string): void;
  err(line: string): void;
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  interactive: boolean;
}

/** Reads lines from standard input, and hidden input in raw mode when it is a terminal. */
export class ConsoleIo implements Io {
  readonly interactive = Boolean(process.stdin.isTTY);
  private buffer = '';
  private waiting: ((line: string | null) => void) | null = null;
  private hidden: ((ch: string) => void) | null = null;
  private ended = false;
  private listening = false;

  out(line: string): void {
    process.stdout.write(line + '\n');
  }

  err(line: string): void {
    process.stderr.write(line + '\n');
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      if (this.hidden) {
        for (const ch of chunk) this.hidden?.(ch);
        return;
      }
      this.buffer += chunk;
      this.deliver();
    });
    process.stdin.on('end', () => {
      this.ended = true;
      this.deliver();
    });
  }

  private deliver(): void {
    if (!this.waiting) return;
    const i = this.buffer.indexOf('\n');
    if (i >= 0) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      const resolveLine = this.waiting;
      this.waiting = null;
      process.stdin.pause();
      resolveLine(line);
    } else if (this.ended) {
      const rest = this.buffer;
      this.buffer = '';
      const resolveLine = this.waiting;
      this.waiting = null;
      resolveLine(rest.length > 0 ? rest : null);
    }
  }

  private readLine(): Promise<string> {
    this.listen();
    return new Promise((resolveLine, reject) => {
      this.waiting = (line) => (line === null ? reject(new Error('Standard input ended before an answer was given.')) : resolveLine(line));
      process.stdin.resume();
      this.deliver();
    });
  }

  async ask(question: string): Promise<string> {
    process.stdout.write(question);
    return (await this.readLine()).trim();
  }

  async askHidden(question: string): Promise<string> {
    process.stdout.write(question);
    if (!process.stdin.isTTY) return this.readLine();
    this.listen();
    const stdin = process.stdin;
    return new Promise((resolveSecret, reject) => {
      let value = '';
      const finish = () => {
        this.hidden = null;
        stdin.setRawMode(false);
        stdin.pause();
        process.stdout.write('\n');
      };
      this.hidden = (ch: string) => {
        if (ch === '\r' || ch === '\n') {
          finish();
          resolveSecret(value);
        } else if (ch === '\u0003') {
          finish();
          reject(new Error('Cancelled.'));
        } else if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else if (ch >= ' ') {
          value += ch;
        }
      };
      stdin.setRawMode(true);
      stdin.resume();
    });
  }
}
