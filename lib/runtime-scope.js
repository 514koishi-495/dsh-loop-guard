// One owner for subscriptions, service bindings and timers of a mounted plugin.
export class RuntimeScope {
  constructor(warn = () => {}) { this.closed = false; this.cleanups = []; this.adapters = new WeakMap(); this.warn = warn; }
  own(dispose) {
    if (typeof dispose !== 'function') return;
    let used = false;
    const release = () => {
      if (used) return; used = true;
      const index=this.cleanups.indexOf(release);if(index>=0)this.cleanups.splice(index,1);
      try { const result = dispose(); result?.catch?.(this.warn); } catch (error) { this.warn(error); }
    };
    if (this.closed) release(); else this.cleanups.push(release);
    return release;
  }
  attach(ctx) {
    if (this.attached) return; this.attached = true;
    this.own(ctx.effect?.(() => () => this.close(), 'loop-guard: runtime'));
  }
  interval(callback, ms) {
    const timer = setInterval(() => { if (!this.closed) callback(); }, ms); timer.unref?.();
    this.own(() => clearInterval(timer)); return timer;
  }
  host(ctx) {
    if (this.adapters.has(ctx)) return this.adapters.get(ctx);
    const adapter = {
      on: (name, handler) => this.own(ctx.on(name, (...args) => this.closed ? undefined : handler(...args))),
      effect: start => this.closed ? undefined : this.own(start()),
      interval: (callback, ms) => this.interval(callback, ms),
      get tools() { return ctx.tools; }, get systemPrompt() { return ctx.systemPrompt; },
      get webServer() { return ctx.webServer; }, get jobs() { return ctx.jobs; },
      get reflect() { return ctx.reflect; }, get logger() { return ctx.logger; },
    };
    if (typeof ctx.inject === 'function') adapter.inject = (services, install) => this.own(ctx.inject(services, holder => {
          if (this.closed) return;
          const child = new RuntimeScope(this.warn); child.attach(holder);
          const detach=this.own(() => child.close());child.own(detach);
          try { return install(child.host(holder)); } catch (error) { child.close(); throw error; }
    }));
    this.adapters.set(ctx, adapter); return adapter;
  }
  close() {
    if (this.closed) return; this.closed = true;
    for (const release of this.cleanups.splice(0).reverse()) release();
  }
}
