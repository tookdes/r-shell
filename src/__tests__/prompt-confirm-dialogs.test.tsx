import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PromptDialog } from '@/components/ui/prompt-dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { IntegratedFileBrowser } from '@/components/integrated-file-browser';
import { FilePanel } from '@/components/file-panel';
import { SettingsModal } from '@/components/settings-modal';
import type { FileEntry } from '@/lib/file-entry-types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
    warning: mocks.toastWarning,
  },
}));

vi.mock('@/lib/async-retry', () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock('@/components/directory-tree', () => ({
  DirectoryTree: () => <div data-testid="directory-tree" />,
}));

vi.mock('@/components/transfer-queue', () => ({
  TransferQueue: () => null,
}));

vi.mock('@/components/ui/resizable', () => ({
  ResizableHandle: () => <div data-testid="resize-handle" />,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  Element.prototype.scrollIntoView = () => {};
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {};
  }
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('PromptDialog shared primitive', () => {
  it('exposes dialog role, focuses input, validates inline, submits on Enter, and handles async pending state', async () => {
    let resolveSubmit: (() => void) | null = null;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open Prompt
          </button>
          <PromptDialog
            open={open}
            onOpenChange={setOpen}
            title="Create Item"
            description="Enter a unique item name."
            label="Item name"
            placeholder="my-item"
            submitLabel="Create"
            cancelLabel="Cancel"
            validate={(v) => (!v.trim() ? 'Item name is required.' : null)}
            onSubmit={onSubmit}
          />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open Prompt' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Create Item' });
    expect(dialog).toBeTruthy();

    const input = screen.getByLabelText('Item name');
    await waitFor(() => expect(document.activeElement).toBe(input));

    // Empty submission shows inline validation error linked via aria-describedby & aria-invalid
    fireEvent.submit(input.closest('form')!);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Item name is required.');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toContain(alert.id);
    expect(onSubmit).not.toHaveBeenCalled();

    // Typing clears validation error
    fireEvent.change(input, { target: { value: 'docs' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();

    // Submitting enters pending state and disables controls
    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).toHaveBeenCalledWith('docs');
    await waitFor(() => {
      expect((input as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    });

    // Resolve async submit -> dialog closes and focus returns to trigger
    await act(async () => {
      resolveSubmit?.();
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('closes on Escape and restores focus to trigger without submitting', async () => {
    const onSubmit = vi.fn();

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Launch Prompt
          </button>
          <PromptDialog
            open={open}
            onOpenChange={setOpen}
            title="New Folder"
            label="Folder name"
            onSubmit={onSubmit}
          />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Launch Prompt' });
    trigger.focus();
    fireEvent.click(trigger);

    const input = screen.getByLabelText('Folder name');
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onSubmit).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe('ConfirmDialog shared primitive', () => {
  it('focuses the safe action and keeps a rejected confirmation retryable', async () => {
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error('Could not reset'));
    const onOpenChange = vi.fn();
    render(<ConfirmDialog open title="Reset?" description="Cannot undo" onConfirm={onConfirm}
      variant="destructive" cancelLabel="Keep" confirmLabel="Proceed" onOpenChange={onOpenChange}/>);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Keep'})));
    fireEvent.click(screen.getByRole('button', {name:'Proceed'}));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not reset');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', {name:'Proceed'}));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('exposes alertdialog role, supports destructive variant, Escape dismissal, and focus restoration', async () => {
    const onConfirm = vi.fn();

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Delete Everything
          </button>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Reset Settings"
            description="Are you sure you want to reset?"
            confirmLabel="Reset"
            cancelLabel="Cancel"
            variant="destructive"
            onConfirm={onConfirm}
          />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Delete Everything' });
    trigger.focus();
    fireEvent.click(trigger);

    const alertDialog = screen.getByRole('alertdialog', { name: 'Reset Settings' });
    expect(alertDialog).toBeTruthy();
    expect(screen.getByText('Are you sure you want to reset?')).toBeTruthy();
    const confirmBtn = screen.getByRole('button', { name: 'Reset' });
    expect(confirmBtn.className).toContain('bg-destructive');

    // Escape closes without confirming and restores focus
    fireEvent.keyDown(alertDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onConfirm).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // Reopen and confirm
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('IntegratedFileBrowser prompt flows', () => {
  beforeEach(() => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_files') return [];
      if (cmd === 'create_directory' || cmd === 'create_file') return true;
      return null;
    });
  });

  it('cancels an open create prompt on session change, even at the same path', async () => {
    const view = render(<IntegratedFileBrowser connectionId="session-A" isConnected />);
    fireEvent.click(screen.getByRole('button', {name: 'New Folder'}));
    const input = screen.getByLabelText('Folder name');
    fireEvent.change(input, {target: {value: 'for-A'}});
    view.rerender(<IntegratedFileBrowser connectionId="session-B" isConnected />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'create_directory')).toBe(false);
  });

  it('does not refresh a stale session or close the next prompt on completion', async () => {
    let finish!: () => void;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'create_directory') return new Promise<void>(res => { finish = res; });
      return [];
    });
    const view = render(<IntegratedFileBrowser connectionId="async-A" isConnected />);
    fireEvent.click(screen.getByRole('button', {name: 'New Folder'}));
    const input = screen.getByLabelText('Folder name');
    fireEvent.change(input, {target: {value: 'kept space '}});
    fireEvent.submit(input.closest('form')!);
    expect(mocks.invoke).toHaveBeenCalledWith('create_directory', {connectionId: 'async-A', path:'/home/kept space '});
    view.rerender(<IntegratedFileBrowser connectionId="async-B" isConnected />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', {name: 'New Folder'}));
    fireEvent.change(screen.getByLabelText('Folder name'), {target: {value: 'for-B'}});
    mocks.invoke.mockClear();
    await act(async () => { finish(); });
    expect((screen.getByLabelText('Folder name') as HTMLInputElement).value).toBe('for-B');
    expect(mocks.invoke).not.toHaveBeenCalledWith('list_files', expect.objectContaining({connectionId: 'async-A'}));
  });

  it('opens PromptDialog for New Folder from toolbar, submits via Enter, and restores focus on Escape', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);

    render(<IntegratedFileBrowser connectionId="conn-1" isConnected />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('list_files', expect.anything()));

    const newFolderBtn = screen.getByRole('button', { name: 'New Folder' });
    newFolderBtn.focus();
    fireEvent.click(newFolderBtn);

    const dialog = screen.getByRole('dialog', { name: 'New Folder' });
    expect(dialog).toBeTruthy();
    const input = screen.getByLabelText('Folder name');
    await waitFor(() => expect(document.activeElement).toBe(input));

    // Escape closes and returns focus to toolbar button
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(newFolderBtn));

    // Reopen and submit valid folder name
    fireEvent.click(newFolderBtn);
    const input2 = screen.getByLabelText('Folder name');
    fireEvent.change(input2, { target: { value: 'reports' } });
    fireEvent.submit(input2.closest('form')!);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('create_directory', {
        connectionId: 'conn-1',
        path: '/home/reports',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it('opens PromptDialog for New File from ActionMenu, submits, and restores focus to directory actions trigger', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);

    render(<IntegratedFileBrowser connectionId="conn-1" isConnected />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('list_files', expect.anything()));

    const dirActionsBtn = screen.getByRole('button', { name: 'Directory actions' });
    dirActionsBtn.focus();
    fireEvent.keyDown(dirActionsBtn, { key: 'Enter' });

    const newFileItem = await screen.findByRole('menuitem', { name: 'New File' });
    fireEvent.click(newFileItem);

    const dialog = await screen.findByRole('dialog', { name: 'New File' });
    expect(dialog).toBeTruthy();
    const input = screen.getByLabelText('File name');
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.change(input, { target: { value: 'notes.txt' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('create_file', {
        connectionId: 'conn-1',
        path: '/home/notes.txt',
        content: '',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(dirActionsBtn));
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });
});

describe('FilePanel prompt flows', () => {
  const sampleEntries: FileEntry[] = [
    {
      name: 'readme.md',
      file_type: 'File',
      size: 128,
      modified: '2026-01-01',
      permissions: '-rw-r--r--',
    },
  ];

  it('invalidates rename when directory changes behind the modal', async () => {
    const panel = React.createRef<import('@/components/file-panel').FilePanelRef>();
    const onLoadDirectory = vi.fn().mockResolvedValue(sampleEntries);
    const onRename = vi.fn();
    render(<FilePanel ref={panel} mode="remote" label="Remote" isActive initialPath="/first"
      onLoadDirectory={onLoadDirectory} onRename={onRename} onFocus={vi.fn()}/>);
    const actions = await screen.findByRole('button', {name: 'Actions for readme.md'});
    fireEvent.keyDown(actions, {key: 'Enter'});
    fireEvent.click(await screen.findByRole('menuitem', {name: 'Rename'}));
    await screen.findByRole('dialog');
    await act(async () => {panel.current!.navigateTo('/second');});
    expect(panel.current!.getCurrentPath()).toBe('/second');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
  });

  it('opens pre-filled PromptDialog for Rename, validates empty/unchanged, submits, and restores focus to row on Escape', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    const onLoadDirectory = vi.fn().mockResolvedValue(sampleEntries);
    const onRename = vi.fn().mockResolvedValue(undefined);

    render(
      <FilePanel
        mode="remote"
        label="Remote"
        isActive
        initialPath="/srv"
        onLoadDirectory={onLoadDirectory}
        onRename={onRename}
        onFocus={vi.fn()}
      />,
    );

    await screen.findByText('readme.md');
    const row = screen.getByText('readme.md').closest('tr')!;
    const rowActionsBtn = screen.getByRole('button', { name: 'Actions for readme.md' });
    rowActionsBtn.focus();
    fireEvent.keyDown(rowActionsBtn, { key: 'Enter' });

    const renameItem = await screen.findByRole('menuitem', { name: 'Rename' });
    fireEvent.click(renameItem);

    const dialog = await screen.findByRole('dialog', { name: 'Rename Item' });
    expect(dialog).toBeTruthy();
    const input = screen.getByLabelText('New name:') as HTMLInputElement;
    expect(input.value).toBe('readme.md');
    await waitFor(() => expect(document.activeElement).toBe(input));

    // Unchanged submission displays inline validation feedback
    fireEvent.submit(input.closest('form')!);
    expect(screen.getByRole('alert').textContent).toBe('Enter a different name.');
    expect(onRename).not.toHaveBeenCalled();

    // Empty submission displays inline validation feedback
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.submit(input.closest('form')!);
    expect(screen.getByRole('alert').textContent).toBe('Name is required.');
    expect(onRename).not.toHaveBeenCalled();

    // Escape closes and restores focus to the triggering row
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));

    // Reopen and submit valid rename
    rowActionsBtn.focus();
    fireEvent.keyDown(rowActionsBtn, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const input2 = await screen.findByLabelText('New name:');
    fireEvent.change(input2, { target: { value: 'README.md' } });
    fireEvent.submit(input2.closest('form')!);

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('/srv/readme.md', '/srv/README.md'));
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it('opens PromptDialog for New Directory from toolbar, validates empty input, and restores focus', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    const onLoadDirectory = vi.fn().mockResolvedValue(sampleEntries);
    const onCreateDirectory = vi.fn().mockResolvedValue(undefined);

    render(
      <FilePanel
        mode="local"
        label="Local"
        isActive
        initialPath="/tmp"
        onLoadDirectory={onLoadDirectory}
        onCreateDirectory={onCreateDirectory}
        onFocus={vi.fn()}
      />,
    );

    await screen.findByText('readme.md');
    const newFolderBtn = screen.getByRole('button', { name: 'New folder' });
    newFolderBtn.focus();
    fireEvent.click(newFolderBtn);

    const dialog = screen.getByRole('dialog', { name: 'New Directory' });
    expect(dialog).toBeTruthy();
    const input = screen.getByLabelText('Directory name:');
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.submit(input.closest('form')!);
    expect(screen.getByRole('alert').textContent).toBe('Directory name is required.');
    expect(onCreateDirectory).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'logs' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(onCreateDirectory).toHaveBeenCalledWith('/tmp/logs'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(newFolderBtn));
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });
});

describe('SettingsModal confirm reset and inline image upload error', () => {
  it('opens ConfirmDialog above SettingsModal on Reset, closes only ConfirmDialog on Escape, and resets only on confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => true);
    const onOpenChange = vi.fn();

    render(<SettingsModal open onOpenChange={onOpenChange} />);

    // Modify font size to detect whether reset occurred
    const resetBtn = screen.getByRole('button', { name: 'Reset to Defaults' });
    resetBtn.focus();
    fireEvent.click(resetBtn);

    const alertDialog = screen.getByRole('alertdialog', { name: 'Reset Settings' });
    expect(alertDialog).toBeTruthy();
    expect(
      screen.getByText('Are you sure you want to reset all settings to defaults?'),
    ).toBeTruthy();

    // Pressing Escape closes ONLY the inner ConfirmDialog, not SettingsModal
    fireEvent.keyDown(alertDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(resetBtn));

    // Confirming closes ConfirmDialog and keeps SettingsModal open
    fireEvent.click(resetBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('shows inline role="alert" error linked to upload button for images > 5 MB without calling alert(), and clears on valid upload', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});

    // Mock FileReader for valid image upload test
    const originalFileReader = globalThis.FileReader;
    class MockFileReader {
      onload: ((ev: ProgressEvent<FileReader>) => void) | null = null;
      readAsDataURL() {
        this.onload?.({
          target: { result: 'data:image/png;base64,AAAA' },
        } as unknown as ProgressEvent<FileReader>);
      }
    }
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader;

    try {
      render(<SettingsModal open onOpenChange={vi.fn()} />);

      const fileInput = screen.getByLabelText('Background Image') as HTMLInputElement;
      const uploadBtn = screen.getByRole('button', { name: /Upload Image/i });

      // Create an oversized (> 5 MB) file
      const oversizedFile = new File(['x'], 'huge.png', { type: 'image/png' });
      Object.defineProperty(oversizedFile, 'size', { value: 6 * 1024 * 1024 });

      fireEvent.change(fileInput, { target: { files: [oversizedFile] } });

      expect(alertSpy).not.toHaveBeenCalled();
      const alertEl = screen.getByRole('alert');
      expect(alertEl.textContent).toBe('Image must be less than 5MB');
      expect(uploadBtn.getAttribute('aria-invalid')).toBe('true');
      expect(uploadBtn.getAttribute('aria-describedby')).toBe(alertEl.id);
      expect(fileInput.getAttribute('aria-invalid')).toBe('true');
      expect(fileInput.getAttribute('aria-describedby')).toBe(alertEl.id);
      expect(fileInput.value).toBe('');

      // Selecting a valid small file clears the inline error
      const validFile = new File(['ok'], 'small.png', { type: 'image/png' });
      Object.defineProperty(validFile, 'size', { value: 1024 });
      fireEvent.change(fileInput, { target: { files: [validFile] } });

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(uploadBtn.getAttribute('aria-invalid')).toBeNull();
      expect(uploadBtn.getAttribute('aria-describedby')).toBeNull();
    } finally {
      globalThis.FileReader = originalFileReader;
      alertSpy.mockRestore();
    }
  });
});
