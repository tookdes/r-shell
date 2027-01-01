import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Vitest resolves the "node" export condition of react-resizable-panels, which
// strips useLayoutEffect for SSR. Load the browser build so panel registration
// and imperative getLayout/setLayout execute as they do in Chromium/WebKit.
vi.mock('react-resizable-panels', async () => {
  return await vi.importActual(
    '../../node_modules/react-resizable-panels/dist/react-resizable-panels.browser.development.esm.js',
  );
});

import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '../components/ui/resizable';

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
});

describe('ResizableHandle click-triggered resize popover', () => {
  it('opens on single pointer click (< 4px travel) and resizes panels via step, preset, and reset buttons', async () => {
    const onLayout = vi.fn();

    render(
      <div style={{ width: 800, height: 400 }}>
        <ResizablePanelGroup direction="horizontal" onLayout={onLayout}>
          <ResizablePanel id="left" order={1} defaultSize={40} minSize={15}>
            <div>Left panel</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="right" order={2} defaultSize={60} minSize={15}>
            <div>Right panel</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separator = screen.getByRole('separator');

    // Single pointer click with 2px movement (< 4px threshold)
    fireEvent.pointerDown(separator, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 102, clientY: 101 });
    fireEvent.pointerUp(window, { clientX: 102, clientY: 101 });

    const dialog = await screen.findByRole('dialog', { name: 'Resize panels' });
    expect(dialog).toBeTruthy();
    expect(screen.getByText('40% / 60%')).toBeTruthy();

    // Expand left panel by 5%
    fireEvent.click(screen.getByRole('button', { name: 'Expand left panel' }));
    expect(screen.getByText('45% / 55%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([45, 55]);

    // Shrink left panel by 5%
    fireEvent.click(screen.getByRole('button', { name: 'Shrink left panel' }));
    expect(screen.getByText('40% / 60%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([40, 60]);

    // Apply 25/75 preset
    fireEvent.click(screen.getByRole('button', { name: 'Set split to 25% / 75%' }));
    expect(screen.getByText('25% / 75%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([25, 75]);

    // Apply 75/25 preset
    fireEvent.click(screen.getByRole('button', { name: 'Set split to 75% / 25%' }));
    expect(screen.getByText('75% / 25%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([75, 25]);

    // Apply 50/50 preset
    fireEvent.click(screen.getByRole('button', { name: 'Set split to 50% / 50%' }));
    expect(screen.getByText('50% / 50%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([50, 50]);

    // Reset restores initial 40/60 layout
    fireEvent.click(screen.getByRole('button', { name: 'Reset panel sizes' }));
    expect(screen.getByText('40% / 60%')).toBeTruthy();
    expect(onLayout).toHaveBeenLastCalledWith([40, 60]);
  });

  it('uses vertical orientation labels for vertical panel groups', async () => {
    const onLayout = vi.fn();

    render(
      <div style={{ width: 800, height: 400 }}>
        <ResizablePanelGroup direction="vertical" onLayout={onLayout}>
          <ResizablePanel id="top" order={1} defaultSize={70} minSize={20}>
            <div>Top panel</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="bottom" order={2} defaultSize={30} minSize={20}>
            <div>Bottom panel</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separator = screen.getByRole('separator');
    fireEvent.click(separator);

    await screen.findByRole('dialog', { name: 'Resize panels' });
    expect(screen.getByRole('button', { name: 'Shrink top panel' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Expand top panel' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Shrink top panel' }));
    expect(onLayout).toHaveBeenLastCalledWith([65, 35]);
  });

  it('resizes only the adjacent panels in a three-panel layout', async () => {
    const onLayout = vi.fn();

    render(
      <div style={{ width: 900, height: 400 }}>
        <ResizablePanelGroup direction="horizontal" onLayout={onLayout}>
          <ResizablePanel id="left" order={1} defaultSize={20} minSize={10}>
            <div>Left</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="center" order={2} defaultSize={60} minSize={20}>
            <div>Center</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="right" order={3} defaultSize={20} minSize={10}>
            <div>Right</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separators = screen.getAllByRole('separator');
    expect(separators).toHaveLength(2);

    // Click second separator (between center and right)
    fireEvent.click(separators[1]);
    await screen.findByRole('dialog', { name: 'Resize panels' });

    fireEvent.click(screen.getByRole('button', { name: 'Shrink left panel' }));
    expect(onLayout).toHaveBeenLastCalledWith([20, 55, 25]);
  });

  it('clamps both adjacent bounds without reallocating a saved sidebar', async () => {
    const onLayout = vi.fn();
    render(<ResizablePanelGroup direction="horizontal" onLayout={onLayout}>
      <ResizablePanel id="left" order={1} minSize={12} maxSize={30} defaultSize={20}/>
      <ResizableHandle/>
      <ResizablePanel id="center" order={2} minSize={30} defaultSize={60}/>
      <ResizableHandle/>
      <ResizablePanel id="right" order={3} minSize={15} maxSize={30} defaultSize={20}/>
    </ResizablePanelGroup>);
    fireEvent.click(screen.getAllByRole('separator')[1]);
    fireEvent.click(await screen.findByRole('button', {name:'Set split to 25% / 75%'}));
    expect(onLayout).toHaveBeenLastCalledWith([20,50,30]);
    fireEvent.click(screen.getByRole('button', {name:'Shrink left panel'}));
    expect(onLayout).toHaveBeenLastCalledWith([20,50,30]);
  });

  it('Space opens without changing splitter arrow/Enter shortcuts; outside focus is not stolen', async () => {
    render(<><ResizablePanelGroup direction="horizontal">
      <ResizablePanel defaultSize={50}/><ResizableHandle/><ResizablePanel defaultSize={50}/>
    </ResizablePanelGroup><button>Outside</button></>);
    const handle = screen.getByRole('separator');
    handle.focus();
    fireEvent.keyDown(handle, {key:' '});
    await screen.findByRole('dialog');
    const outside = screen.getByRole('button',{name:'Outside'});
    outside.focus();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(outside);
  });

  it('ignores another touch contact and late compatibility clicks after a cancelled press', async () => {
    render(<ResizablePanelGroup direction="horizontal">
      <ResizablePanel defaultSize={50}/><ResizableHandle/><ResizablePanel defaultSize={50}/>
    </ResizablePanelGroup>);
    const handle = screen.getByRole('separator');
    const send = (type: string, target: EventTarget, id: number, primary: boolean) =>
      fireEvent(target as HTMLElement, new PointerEvent(type, { bubbles:true, button:0,
        pointerType:'touch', pointerId:id, isPrimary:primary, clientX:20, clientY:20 }));
    send('pointerdown', handle, 1, true);
    send('pointerdown', handle, 2, false);
    send('pointerup', handle, 2, false);
    expect(screen.queryByRole('dialog')).toBeNull();
    send('pointercancel', handle, 1, true);
    await new Promise(resolve => setTimeout(resolve, 10));
    fireEvent.click(handle, {detail:1});
    expect(screen.queryByRole('dialog')).toBeNull();
    send('pointerdown', handle, 3, true);
    send('pointerup', handle, 3, true);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('does not open the popover when the user drags past the 4px threshold', () => {
    render(
      <div style={{ width: 800, height: 400 }}>
        <ResizablePanelGroup direction="horizontal">
          <ResizablePanel id="left" order={1} defaultSize={50}>
            <div>Left</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="right" order={2} defaultSize={50}>
            <div>Right</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separator = screen.getByRole('separator');
    fireEvent.pointerDown(separator, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 106, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 106, clientY: 100 });
    fireEvent.click(separator);

    expect(screen.queryByRole('dialog', { name: 'Resize panels' })).toBeNull();
  });

  it('preserves onDoubleClick reset without leaving the popover open', () => {
    const onDoubleClick = vi.fn();

    render(
      <div style={{ width: 800, height: 400 }}>
        <ResizablePanelGroup direction="horizontal">
          <ResizablePanel id="left" order={1} defaultSize={50}>
            <div>Left</div>
          </ResizablePanel>
          <ResizableHandle onDoubleClick={onDoubleClick} />
          <ResizablePanel id="right" order={2} defaultSize={50}>
            <div>Right</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separator = screen.getByRole('separator');
    fireEvent.click(separator);
    fireEvent.doubleClick(separator);

    expect(onDoubleClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Resize panels' })).toBeNull();
  });

  it('dismisses on Escape and returns focus to the triggering separator', async () => {
    render(
      <div style={{ width: 800, height: 400 }}>
        <ResizablePanelGroup direction="horizontal">
          <ResizablePanel id="left" order={1} defaultSize={50}>
            <div>Left</div>
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="right" order={2} defaultSize={50}>
            <div>Right</div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const separator = screen.getByRole('separator');
    fireEvent.click(separator);

    const dialog = await screen.findByRole('dialog', { name: 'Resize panels' });
    fireEvent.keyDown(dialog, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Resize panels' })).toBeNull();
    });
    expect(document.activeElement).toBe(separator);
  });
});
