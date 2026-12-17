// One request at a time; hidden surfaces stop polling until visible again.
        function pollJson(url, { interval = 3000, onData, onError }) {
          let closed = false, inFlight = false, timer, controller, failures = 0, latest, revision = 0, refreshPending = false;
          const visible = () => typeof document === 'undefined' || !document.hidden;
          const delay = () => failures ? Math.min(60000, 3000 * 2 ** Math.min(5, failures)) : (typeof interval === 'function' ? interval(latest) : interval);
          const load = async () => {
            if (closed || inFlight || !visible()) return;
            const generation = revision;
            inFlight = true; controller = new AbortController();
            const guard = window.setTimeout(() => controller.abort(), 10000);
            try {
              const response = await fetch(url, { cache: 'no-store', headers: { accept: 'application/json' }, signal: controller.signal });
              if (!response.ok) throw new Error('HTTP ' + response.status);
              const value = await response.json();
              if (!closed && generation === revision) { latest = value; failures = 0; onData(value); }
            } catch (error) {
              if (!closed && visible() && generation === revision) { failures++; onError?.(error); }
            } finally {
              window.clearTimeout(guard); inFlight = false; controller = null;
              if (!closed && visible()) {
                if (refreshPending) { refreshPending = false; void load(); }
                else timer = window.setTimeout(load, delay());
              }
            }
          };
          const visibility = () => {
            window.clearTimeout(timer);
            if (visible()) { failures = 0; void load(); } else controller?.abort();
          };
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
          void load();
          const stop = () => { closed = true; window.clearTimeout(timer); controller?.abort(); window.removeEventListener?.('loopguard:changed', stop.refresh); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility); };
          stop.refresh = () => { revision++; window.clearTimeout(timer); if (inFlight) refreshPending = true; else if (!closed) void load(); };
          window.addEventListener?.('loopguard:changed', stop.refresh);
          return stop;
        }
