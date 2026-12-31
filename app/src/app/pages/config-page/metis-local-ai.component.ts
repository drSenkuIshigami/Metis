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
      <section class="config-section">
        <h3>Local AI for Kairos</h3>
        @if (status(); as info) {
          <p>
            {{ info.ram }} GB RAM ·
            {{ info.vram === null ? 'VRAM unknown' : info.vram + ' GB VRAM' }}
          </p>
          @if (info.enabled) {
            <p>
              Enabled · Qwen3.5 {{ info.installed }} ·
              {{ info.backend === 'cpu' ? 'CPU' : 'Vulkan GPU' }}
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
              Local Network Only blocks downloads. Import requires an installed runtime.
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
            <button
              type="button"
              [disabled]="busy()"
              (click)="setup('import')"
            >
              Import GGUF
            </button>
            @if (!info.enabled && info.installed) {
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
  readonly busy = signal(false);
  readonly message = signal('');

  constructor() {
    if (this.supported) void this.refresh();
  }

  private async refresh(): Promise<void> {
    try {
      const info = await window.ea.getMetisLocalAi();
      this.status.set(info);
      this.selected.set(info.installed ?? info.recommended ?? '');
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
      'Preparing and verifying the model. Large downloads may take a while.',
    );
    try {
      const enabled = await window.ea.setupMetisLocalAi({
        source,
        backend: this.backend(),
        modelId: this.selected(),
      });
      this.message.set(enabled ? 'Local AI is ready for Kairos.' : 'Setup cancelled.');
      await this.refresh();
    } catch (error) {
      this.message.set(error instanceof Error ? error.message : 'Local AI setup failed.');
    } finally {
      this.busy.set(false);
    }
  }

  async disable(): Promise<void> {
    try {
      await window.ea.disableMetisLocalAi();
      this.message.set('Local AI disabled. The model remains installed.');
      await this.refresh();
    } catch {
      this.message.set('Could not disable local AI.');
    }
  }
}
