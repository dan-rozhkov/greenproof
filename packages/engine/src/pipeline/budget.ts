export class Budget {
  private usedMs = 0;
  private readonly samples: number[] = [];
  constructor(private readonly limitMs: number) {}

  /** Длительность одиночного прогона без поломки (трассировка) — база для медианы. */
  addSample(ms: number): void {
    this.samples.push(ms);
    this.usedMs += ms;
  }
  add(ms: number): void {
    this.usedMs += ms;
  }
  get medianMs(): number {
    if (this.samples.length === 0) return 0;
    const s = [...this.samples].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  }
  /** Хватает ли остатка на ещё один одиночный прогон. */
  canAfford(): boolean {
    return this.limitMs - this.usedMs >= this.medianMs;
  }
  /** Остаток бюджета, мс (не меньше нуля). */
  get remainingMs(): number {
    return Math.max(0, this.limitMs - this.usedMs);
  }
  get usedMinutes(): number {
    return Math.round((this.usedMs / 60000) * 100) / 100;
  }
}
