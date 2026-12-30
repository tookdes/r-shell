import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeSingleSegmentFileName } from '@/lib/file-entry-types';
import { FileBrowserView } from '@/components/file-browser-view';
import { FileEditorView } from '@/components/file-editor-view';
import { IntegratedFileBrowser } from '@/components/integrated-file-browser';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
  save: vi.fn(),
  open: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: mocks.save,
  open: mocks.open,
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.success,
    info: mocks.info,
    warning: mocks.warning,
    error: mocks.error,
  },
}));

vi.mock('@/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}));

vi.mock('@/components/file-panel', () => ({
  FilePanel: React.forwardRef((_props: unknown, ref: React.ForwardedRef<unknown>) => {
    React.useImperativeHandle(ref, () => ({
      refresh: vi.fn(),
      getCurrentPath: () => '/downloads',
      getSelectedEntries: () => [],
    }));
    return <div data-testid="mock-file-panel" />;
  }),
}));

vi.mock('@/components/code-editor', () => ({
  CodeEditor: () => <div data-testid="mock-code-editor" />,
}));

vi.mock('@/components/directory-tree', () => ({
  DirectoryTree: () => <div data-testid="mock-directory-tree" />,
}));

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => <hr />,
  ContextMenuSub: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/lib/use-webview-file-drop', () => ({
  useWebviewFileDrop: () => ({ isDragging: false }),
}));

describe('sanitizeSingleSegmentFileName', () => {
  it('strips traversal segments, separators, NUL bytes, and Windows drive prefixes', () => {
    expect(sanitizeSingleSegmentFileName('../../TRAVERSAL_MARKER.txt')).toBe('TRAVERSAL_MARKER.txt');
    expect(sanitizeSingleSegmentFileName('..\\..\\marker.txt')).toBe('marker.txt');
    expect(sanitizeSingleSegmentFileName('/etc/passwd')).toBe('passwd');
    expect(sanitizeSingleSegmentFileName('C:\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeSingleSegmentFileName('C:evil.txt')).toBe('evil.txt');
    expect(sanitizeSingleSegmentFileName('bad\0name.txt')).toBe('badname.txt');
    expect(sanitizeSingleSegmentFileName('..', 'preview')).toBe('preview');
    expect(sanitizeSingleSegmentFileName('.', 'preview')).toBe('preview');
    expect(sanitizeSingleSegmentFileName('', 'preview')).toBe('preview');
  });

  it('sanitizes Windows reserved device names, NTFS streams, reserved chars, and trailing dots/spaces', () => {
    expect(sanitizeSingleSegmentFileName('CON')).toBe('_CON');
    expect(sanitizeSingleSegmentFileName('con.txt')).toBe('_con.txt');
    expect(sanitizeSingleSegmentFileName('NUL .tar.gz')).toBe('_NUL .tar.gz');
    expect(sanitizeSingleSegmentFileName('COM1')).toBe('_COM1');
    expect(sanitizeSingleSegmentFileName('LPT9.log')).toBe('_LPT9.log');
    expect(sanitizeSingleSegmentFileName('notes.txt:Zone.Identifier')).toBe('notes.txt');
    expect(sanitizeSingleSegmentFileName(':$DATA', 'preview')).toBe('preview');
    expect(sanitizeSingleSegmentFileName('trailing...')).toBe('trailing');
    expect(sanitizeSingleSegmentFileName('trailing   ')).toBe('trailing');
    expect(sanitizeSingleSegmentFileName('bad<name>?.txt')).toBe('bad_name__.txt');
  });

  it('preserves valid filenames with spaces, Unicode, and non-traversal dots', () => {
    expect(sanitizeSingleSegmentFileName('archive.tar.gz')).toBe('archive.tar.gz');
    expect(sanitizeSingleSegmentFileName('..hidden-file')).toBe('..hidden-file');
    expect(sanitizeSingleSegmentFileName('report..txt')).toBe('report..txt');
    expect(sanitizeSingleSegmentFileName('文档 1.pdf')).toBe('文档 1.pdf');
  });
});

describe('FileBrowserView download confinement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listen.mockResolvedValue(() => {});
  });

  afterEach(cleanup);

  it('routes rshell-drop-transfer downloads through download_remote_file_confined with transferId', async () => {
    const downloadRoot = '/tmp/download-root';
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_home_directory') return '/home/user';
      if (command === 'download_remote_file_confined') {
        throw new Error('Unsafe remote relative path: ../../TRAVERSAL_MARKER.txt');
      }
      return undefined;
    });

    render(
      <FileBrowserView
        connectionId="conn-sftp"
        connectionName="Test SFTP"
        isConnected
      />,
    );

    await act(async () => {
      document.dispatchEvent(
        new CustomEvent('rshell-drop-transfer', {
          detail: {
            targetMode: 'local',
            targetPath: downloadRoot,
            sourcePath: '/remote',
            files: [{ name: '../../TRAVERSAL_MARKER.txt', file_type: 'File', size: 22 }],
          },
        }),
      );
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        'download_remote_file_confined',
        expect.objectContaining({
          connectionId: 'conn-sftp',
          remoteRoot: '/remote',
          destinationRoot: downloadRoot,
          remoteRelativePath: '../../TRAVERSAL_MARKER.txt',
          destinationRelativePath: '../../TRAVERSAL_MARKER.txt',
          transferId: expect.any(String),
        }),
      );
    });

    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file'),
    ).toBe(false);
  });
});

describe('FileEditorView preview download confinement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('sanitizes traversal fileName and downloads into confined preview directory', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_home_directory') return '/home/user';
      if (command === 'create_local_directory_confined') return undefined;
      if (command === 'download_remote_file_confined') return { success: true };
      if (command === 'open_in_os') return undefined;
      return undefined;
    });

    render(
      <FileEditorView
        connectionId="conn-ssh"
        filePath="/remote/dir/TRAVERSAL_MARKER.bin"
        fileName="../../TRAVERSAL_MARKER.bin"
        isConnected
      />,
    );

    const openButton = await screen.findByRole('button', {
      name: /download.*open|open with default/i,
    });
    fireEvent.click(openButton);

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('create_local_directory_confined', {
        destinationRoot: '/home/user',
        relativePath: '.rshell-preview',
      });
      expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
        connectionId: 'conn-ssh',
        remoteRoot: '/remote/dir',
        destinationRoot: '/home/user/.rshell-preview',
        remoteRelativePath: 'TRAVERSAL_MARKER.bin',
        destinationRelativePath: 'TRAVERSAL_MARKER.bin',
      });
      expect(mocks.invoke).toHaveBeenCalledWith('open_in_os', {
        path: '/home/user/.rshell-preview/TRAVERSAL_MARKER.bin',
      });
    });

    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file'),
    ).toBe(false);
  });
});

describe('IntegratedFileBrowser download confinement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listen.mockResolvedValue(() => {});
  });

  afterEach(cleanup);

  it('sanitizes defaultPath for single-file save dialog and confines multi-file downloads', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return [
          {
            name: '../../evil.txt',
            size: 10,
            modified: '2026-01-15 12:00',
            permissions: '-rw-r--r--',
            file_type: 'File',
            owner: 'user',
            group: 'user',
          },
          {
            name: 'normal.txt',
            size: 15,
            modified: '2026-01-15 12:00',
            permissions: '-rw-r--r--',
            file_type: 'File',
            owner: 'user',
            group: 'user',
          },
        ];
      }
      if (command === 'download_remote_file_confined') {
        return { success: true, bytes_transferred: 15 };
      }
      if (command === 'download_remote_file') {
        return { success: true, bytes_transferred: 10 };
      }
      return undefined;
    });

    mocks.save.mockResolvedValue('/Users/alice/Desktop/evil.txt');
    mocks.open.mockResolvedValue('/Users/alice/Downloads');

    render(
      <IntegratedFileBrowser
        connectionId="conn-integrated"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('../../evil.txt');

    // Trigger single-file download via context menu -> save dialog must receive sanitized defaultPath
    const downloadButtons = screen.getAllByRole('button', { name: /^download$/i });
    fireEvent.click(downloadButtons[0]);

    await waitFor(() => {
      expect(mocks.save).toHaveBeenCalledWith({ defaultPath: 'evil.txt' });
    });

    // Wait for explicit single-file download to complete
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        'download_remote_file',
        expect.objectContaining({
          connectionId: 'conn-integrated',
          localPath: '/Users/alice/Desktop/evil.txt',
          transferId: expect.any(String),
        }),
      );
    });

    // Select both files via Ctrl+A and trigger multi-file download -> must route through download_remote_file_confined
    mocks.invoke.mockClear();
    fireEvent.keyDown(document, { key: 'a', ctrlKey: true });

    const downloadSelectedButtons = await screen.findAllByRole('button', {
      name: /download.*selected/i,
    });
    fireEvent.click(downloadSelectedButtons[0]);

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        'download_remote_file_confined',
        expect.objectContaining({
          connectionId: 'conn-integrated',
          remoteRoot: '/home',
          destinationRoot: '/Users/alice/Downloads',
          remoteRelativePath: '../../evil.txt',
          destinationRelativePath: '../../evil.txt',
          transferId: expect.any(String),
        }),
      );
    });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        'download_remote_file_confined',
        expect.objectContaining({
          connectionId: 'conn-integrated',
          remoteRoot: '/home',
          destinationRoot: '/Users/alice/Downloads',
          remoteRelativePath: 'normal.txt',
          destinationRelativePath: 'normal.txt',
          transferId: expect.any(String),
        }),
      );
    });
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file'),
    ).toBe(false);
  });
});
