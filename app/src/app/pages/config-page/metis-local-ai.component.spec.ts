import { fakeAsync, flushMicrotasks, TestBed } from '@angular/core/testing';
import { MetisLocalAiComponent } from './metis-local-ai.component';

describe('MetisLocalAiComponent', () => {
  const original = window.ea;
  afterEach(() => {
    window.ea = original;
  });

  it('keeps the setup controls hidden on unsupported platforms', () => {
    window.ea = undefined as unknown as typeof window.ea;
    const fixture = TestBed.createComponent(MetisLocalAiComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('section')).toBeNull();
  });

  it('selects the recommended GPU model and handles setup and disable', fakeAsync(() => {
    const info = {
      ram: 8,
      vram: 8,
      models: [
        { id: '9B', label: 'Qwen3.5-9B', size: 5000000000, minRam: 16, minVram: 8 },
      ],
      recommended: '9B',
      backend: 'cpu',
      installed: null,
      enabled: false,
      downloadsAllowed: true,
    };
    const setup = jasmine.createSpy('setup').and.resolveTo(true);
    const disable = jasmine.createSpy('disable').and.resolveTo();
    window.ea = {
      metisLocalAiSupported: true,
      getMetisLocalAi: async () => info,
      setupMetisLocalAi: setup,
      disableMetisLocalAi: disable,
    } as unknown as typeof window.ea;
    const fixture = TestBed.createComponent(MetisLocalAiComponent);
    flushMicrotasks();
    fixture.detectChanges();
    const component = fixture.componentInstance;
    expect(component.selected()).toBe('9B');
    expect(component.backend()).toBe('vulkan');
    void component.setup('download');
    void component.setup('import');
    flushMicrotasks();
    expect(setup).toHaveBeenCalledOnceWith({
      source: 'download',
      backend: 'vulkan',
      modelId: '9B',
    });
    expect(component.message()).toContain('ready');
    void component.disable();
    flushMicrotasks();
    expect(disable).toHaveBeenCalledTimes(1);
  }));

  it('allows automatic import and local server setup with downloads blocked', fakeAsync(() => {
    const setup = jasmine.createSpy('setup').and.resolveTo(true);
    window.ea = {
      metisLocalAiSupported: true,
      getMetisLocalAi: async () => ({
        ram: 16,
        vram: null,
        models: [],
        recommended: null,
        installed: null,
        backend: 'cpu',
        enabled: false,
        downloadsAllowed: false,
        offlineRuntimeAvailable: true,
      }),
      setupMetisLocalAi: setup,
    } as unknown as typeof window.ea;
    const fixture = TestBed.createComponent(MetisLocalAiComponent);
    flushMicrotasks();
    fixture.detectChanges();
    const component = fixture.componentInstance;
    void component.setup('import');
    flushMicrotasks();
    expect(setup).toHaveBeenCalledWith({ source: 'import', backend: 'auto' });
    component.port.set(1234);
    component.serverModel.set('example');
    void component.setup('server');
    flushMicrotasks();
    expect(setup).toHaveBeenCalledWith({
      source: 'server',
      server: { port: 1234, model: 'example' },
    });
  }));
});
