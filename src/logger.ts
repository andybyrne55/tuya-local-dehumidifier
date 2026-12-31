/**
 * Thin logging wrapper. Info = user-level events; debug = protocol traffic, shown at info level
 * only when the device's `debug` option is on. Keys are never logged.
 */

export interface LogSink {
  info(message: string, ...params: unknown[]): void;
  warn(message: string, ...params: unknown[]): void;
  error(message: string, ...params: unknown[]): void;
  debug(message: string, ...params: unknown[]): void;
}

export class DeviceLogger {
  constructor(
    private readonly sink: LogSink,
    private readonly prefix: string,
    private readonly debugEnabled: boolean,
  ) {}

  info(message: string): void {
    this.sink.info(`${this.prefix}: ${message}`);
  }

  warn(message: string): void {
    this.sink.warn(`${this.prefix}: ${message}`);
  }

  error(message: string): void {
    this.sink.error(`${this.prefix}: ${message}`);
  }

  debug(message: string): void {
    if (this.debugEnabled) {
      this.sink.info(`${this.prefix} [debug]: ${message}`);
    } else {
      this.sink.debug(`${this.prefix}: ${message}`);
    }
  }
}
