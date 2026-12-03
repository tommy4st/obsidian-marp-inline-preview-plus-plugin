import type { PresentationTimerState } from './types';

/**
 * Shared state for one deck. The audience and presenter views both get the
 * same instance via getOrCreate (popouts share the main window's JS context),
 * so plain events are enough to keep them in sync.
 */
export class PresentationSession {
  private static instances = new Map<string, PresentationSession>();

  public filePath: string;
  public currentSlide = 0;
  public totalSlides = 0;
  public isBlackout = false;
  public isWhiteout = false;
  /** While running, `startedAt` is the wall-clock time at which elapsed was 0. */
  public timer: PresentationTimerState = {
    isRunning: false,
    elapsedSeconds: 0,
    startedAt: null,
  };

  private timerInterval: ReturnType<typeof setInterval> | null = null;
  private refCount = 0;
  private listeners = new Map<string, Set<Function>>();

  private constructor(filePath: string, totalSlides = 0) {
    this.filePath = filePath;
    this.totalSlides = Math.max(0, totalSlides);
  }

  public static getOrCreate(filePath: string, totalSlides = 0): PresentationSession {
    let session = this.instances.get(filePath);
    if (!session) {
      session = new PresentationSession(filePath, totalSlides);
      this.instances.set(filePath, session);
    } else if (totalSlides > 0 && session.totalSlides !== totalSlides) {
      session.setTotalSlides(totalSlides);
    }
    session.refCount++;
    return session;
  }

  public static get(filePath: string): PresentationSession | undefined {
    return this.instances.get(filePath);
  }

  public release(): void {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0) {
      this.destroy();
    }
  }

  public setTotalSlides(total: number): void {
    this.totalSlides = Math.max(0, total);
    if (this.currentSlide >= this.totalSlides) {
      this.currentSlide = Math.max(0, this.totalSlides - 1);
    }
    this.emit('slide-change', this.currentSlide, this.totalSlides);
  }

  // --- Navigation Controls ---

  public next(): boolean {
    return this.currentSlide < this.totalSlides - 1 ? this.goTo(this.currentSlide + 1) : false;
  }

  public prev(): boolean {
    return this.currentSlide > 0 ? this.goTo(this.currentSlide - 1) : false;
  }

  public first(): boolean {
    return this.goTo(0);
  }

  public last(): boolean {
    return this.goTo(Math.max(0, this.totalSlides - 1));
  }

  public goTo(index: number): boolean {
    const clamped = Math.max(0, Math.min(index, Math.max(0, this.totalSlides - 1)));
    if (clamped === this.currentSlide && !this.isBlackout && !this.isWhiteout) return false;
    this.currentSlide = clamped;
    this.setBlank('none');
    this.emit('slide-change', this.currentSlide, this.totalSlides);
    return true;
  }

  // --- Blank Screen Controls ---

  public getBlank(): 'none' | 'black' | 'white' {
    return this.isBlackout ? 'black' : this.isWhiteout ? 'white' : 'none';
  }

  public setBlank(blank: 'none' | 'black' | 'white'): void {
    const wasBlack = this.isBlackout;
    const wasWhite = this.isWhiteout;
    this.isBlackout = blank === 'black';
    this.isWhiteout = blank === 'white';
    if (this.isBlackout !== wasBlack || this.isWhiteout !== wasWhite) {
      this.emit('blank-change', blank);
    }
  }

  public toggleBlackout(): void {
    this.setBlank(this.isBlackout ? 'none' : 'black');
  }

  public toggleWhiteout(): void {
    this.setBlank(this.isWhiteout ? 'none' : 'white');
  }

  public clearBlank(): void {
    this.setBlank('none');
  }

  // --- Timer Controls ---
  // Elapsed time is derived from Date.now(), not from counting ticks: the
  // interval is throttled while the presenter's window is occluded.

  private notifyTimer(): void {
    this.emit('timer-tick', { ...this.timer });
  }

  private tick = (): void => {
    if (this.timer.startedAt === null) return;
    this.timer.elapsedSeconds = Math.floor((Date.now() - this.timer.startedAt) / 1000);
    this.notifyTimer();
  };

  public startTimer(): void {
    if (this.timer.isRunning) return;
    this.timer.isRunning = true;
    this.timer.startedAt = Date.now() - this.timer.elapsedSeconds * 1000;
    this.timerInterval = setInterval(this.tick, 1000);
    this.notifyTimer();
  }

  public pauseTimer(): void {
    if (!this.timer.isRunning) return;
    this.tick();
    this.timer.isRunning = false;
    this.timer.startedAt = null;
    this.stopTimerInterval();
    this.notifyTimer();
  }

  public resetTimer(): void {
    this.timer.elapsedSeconds = 0;
    if (this.timer.isRunning) this.timer.startedAt = Date.now();
    this.notifyTimer();
  }

  private stopTimerInterval(): void {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  // --- Event Subscription ---

  public on(event: 'slide-change', cb: (index: number, total: number) => void): () => void;
  public on(event: 'timer-tick', cb: (timer: PresentationTimerState) => void): () => void;
  public on(event: 'blank-change', cb: (blank: 'none' | 'black' | 'white') => void): () => void;
  public on(event: 'destroy', cb: () => void): () => void;
  public on(event: string, cb: any): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  }

  private emit(event: string, ...args: any[]): void {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      for (const cb of Array.from(callbacks)) {
        cb(...args);
      }
    }
  }

  public destroy(): void {
    this.stopTimerInterval();
    this.emit('destroy');
    this.listeners.clear();
    PresentationSession.instances.delete(this.filePath);
  }
}
