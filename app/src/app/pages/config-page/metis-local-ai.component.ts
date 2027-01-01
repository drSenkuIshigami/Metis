import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import type {
  AiBackend,
  AiSetup,
  AiStatus,
} from '../../../../electron/shared-with-frontend/metis-local-ai.model';

@Component({
  selector: 'metis-local-ai',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (supported) {
      <section>
        <h3>Local AI for Kairos</h3>
        @if (status(); as info) {
          <p>
            {{ info.ram }} GB RAM ·
            {{ info.vram === null ? 'VRAM unknown' : info.vram + ' GB VRAM' }}
          </p>
          @if (info.enabled) {
            <p>
              Enabled · {{ info.installedLabel ?? info.installed }} ·
              {{
                info.server
                  ? '127.0.0.1:' + info.server.port
                  : info.backend === 'cpu'
                    ? 'CPU'
                    : 'Vulkan GPU'
              }}
            </p>
          }
          <label for="local-ai-model">Model</label>
          <select
            id="local-ai-model"
            [disabled]="busy()"
            [value]="selected()"
            (change)="selected.set($any($event.target).value)"
          >
            <option value="">Choose a model</option>
            @for (model of info.models; track model.id) {
              <option [value]="model.id">
                {{ model.label }} · {{ (model.size / 1000000000).toFixed(2) }} GB ·
                {{ model.minRam }} GB RAM or {{ model.minVram }} GB VRAM
                {{ info.recommended === model.id ? '· Recommended' : '' }}
              </option>
            }
          </select>
          <label for="local-ai-backend">Processor</label>
          <select
            id="local-ai-backend"
            [disabled]="busy()"
            [value]="backend()"
            (change)="backend.set($any($event.target).value)"
          >
            <option value="cpu">CPU</option>
            <option value="vulkan">Vulkan GPU</option>
          </select>
          @if (!info.downloadsAllowed) {
            <p>
              Local Network Only blocks downloads. You can use a local server or import a
              GGUF
              {{
                info.offlineRuntimeAvailable
                  ? 'with the bundled runtime.'
                  : 'if the selected runtime is installed.'
              }}
            </p>
          }
          @if (!info.recommended) {
            <p>Local AI needs at least 4 GB of RAM. Offline planning is available.</p>
          }
          <div class="actions">
            <button
              type="button"
              [disabled]="busy() || !selected() || !info.downloadsAllowed"
              (click)="setup('download')"
            >
              Download &amp; enable
            </button>
            @if (!info.enabled && info.installed && !info.server) {
              <button
                type="button"
                [disabled]="busy()"
                (click)="setup('installed')"
              >
                Enable installed model
              </button>
            }
            @if (info.enabled || busy()) {
              <button
                type="button"
                (click)="disable()"
              >
                {{ busy() ? 'Cancel setup' : 'Disable local AI' }}
              </button>
            }
          </div>
          <label for="local-ai-import-backend">Processor for GGUF imports</label>
          <select
            id="local-ai-import-backend"
            [disabled]="busy()"
            [value]="importBackend()"
            (change)="importBackend.set($any($event.target).value)"
          >
            <option value="auto">Automatic</option>
            <option value="cpu">CPU</option>
            <option value="vulkan">Vulkan GPU</option>
          </select>
          <button
            type="button"
            [disabled]="busy()"
            (click)="setup('import')"
          >
            Import GGUF
          </button>
          <details [open]="!!info.server">
            <summary>Use existing local server</summary>
            <p>
              Start an OpenAI-compatible server on this PC. Use port 11434 for Ollama or
              1234 for LM Studio, unless you changed it.
            </p>
            <label for="local-ai-port">Port on 127.0.0.1</label>
            <input
              id="local-ai-port"
              type="number"
              min="1"
              max="65535"
              [disabled]="busy()"
              [value]="port()"
              (input)="port.set($any($event.target).valueAsNumber)"
            />
            <label for="local-ai-server-model">Model name</label>
            <input
              id="local-ai-server-model"
              maxlength="200"
              [disabled]="busy()"
              [value]="serverModel()"
              (input)="serverModel.set($any($event.target).value)"
            />
            <button
              type="button"
              [disabled]="busy() || !serverModel().trim() || !validPort()"
              (click)="setup('server')"
            >
              Test &amp; enable
            </button>
          </details>
        }
        <p role="status">{{ message() }}</p>
      </section>
    }
  `,
  styles: [
    `
      section {
        display: grid;
        gap: 0.65rem;
        padding: 1rem;
      }
      h3,
      p {
        margin: 0;
      }
      details > :not(summary) {
        display: block;
        margin-top: 0.65rem;
      }
      summary {
        cursor: pointer;
      }
      input,
      select,
      button {
        color: inherit;
        background: transparent;
        padding: 0.6rem;
        border: 1px solid currentColor;
        border-radius: 0.4rem;
      }
      option {
        color: CanvasText;
        background: Canvas;
      }
      select {
        min-width: 0;
        max-width: 100%;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 0.5rem;
      }
      button {
        cursor: pointer;
      }
      button:disabled {
        opacity: 0.5;
        cursor: default;
      }
    `,
  ],
})
export class MetisLocalAiComponent {
  readonly supported = !!window.ea?.metisLocalAiSupported;
  readonly status = signal<AiStatus | null>(null);
  readonly selected = signal('');
  readonly backend = signal<AiBackend>('cpu');
  readonly importBackend = signal<AiBackend | 'auto'>('auto');
  readonly port = signal(11434);
  readonly serverModel = signal('');
  readonly busy = signal(false);
  validPort(): boolean {
    return Number.isInteger(this.port()) && this.port() >= 1 && this.port() <= 65535;
  }
  readonly message = signal('');

  constructor() {
    if (this.supported) void this.refresh();
  }

  private async refresh(): Promise<void> {
    try {
      const info = await window.ea.getMetisLocalAi();
      this.status.set(info);
      this.selected.set(
        info.models.some((m) => m.id === info.installed)
          ? info.installed!
          : (info.recommended ?? ''),
      );
      if (info.server) {
        this.port.set(info.server.port);
        this.serverModel.set(info.server.model);
      }
      const choice = info.models.find((m) => m.id === this.selected());
      this.backend.set(
        !info.installed && choice && choice.minRam > info.ram ? 'vulkan' : info.backend,
      );
    } catch {
      this.message.set('Could not read local AI settings.');
    }
  }

  async setup(source: AiSetup['source']): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.message.set(
      source === 'server'
        ? 'Testing the local server…'
        : 'Preparing and verifying the model…',
    );
    try {
      const request: AiSetup =
        source === 'server'
          ? { source, server: { port: this.port(), model: this.serverModel().trim() } }
          : source === 'import'
            ? { source, backend: this.importBackend() }
            : source === 'download'
              ? { source, backend: this.backend(), modelId: this.selected() }
              : { source, backend: this.backend() };
      const enabled = await window.ea.setupMetisLocalAi(request);
      this.message.set(enabled ? 'Local AI is ready for Kairos.' : 'Setup cancelled.');
      await this.refresh();
    } catch (error) {
      this.message.set(
        error instanceof Error
          ? error.message.replace(
              /^Error invoking remote method 'METIS_AI_SETUP': Error: /,
              '',
            )
          : 'Local AI setup failed.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async disable(): Promise<void> {
    try {
      await window.ea.disableMetisLocalAi();
      this.message.set('Local AI disabled.');
      await this.refresh();
    } catch {
      this.message.set('Could not disable local AI.');
    }
  }
}
