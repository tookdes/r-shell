import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryTransferDialog } from '../components/directory-transfer-dialog';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.success,
    warning: mocks.warning,
    error: mocks.error,
  },
}));

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

describe('DirectoryTransferDialog download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('preserves nested directories, spaces, and Unicode', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_remote_files_recursive') {
        return [
          {
            relative_path: '子目录',
            name: '子目录',
            size: 0,
            modified: null,
            file_type: 'Directory',
          },
          {
            relative_path: '子目录/report 1.txt',
            name: 'report 1.txt',
            size: 12,
            modified: null,
            file_type: 'File',
          },
          {
            relative_path: 'README.md',
            name: 'README.md',
            size: 5,
            modified: null,
            file_type: 'File',
          },
        ];
      }
      if (command === 'download_remote_file_confined') {
        return { success: true, bytes_transferred: 1 };
      }
      return undefined;
    });
    const onComplete = vi.fn();

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/release files"
        destPath="C:/Downloads"
        destinationDirectoryName="release files"
        onComplete={onComplete}
      />,
    );

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());

    expect(mocks.invoke).toHaveBeenCalledWith('create_local_directory_confined', {
      destinationRoot: 'C:/Downloads',
      relativePath: 'release files',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('create_local_directory_confined', {
      destinationRoot: 'C:/Downloads',
      relativePath: 'release files/子目录',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
      connectionId: 'conn-1',
      remoteRoot: '/srv/release files',
      destinationRoot: 'C:/Downloads',
      remoteRelativePath: '子目录/report 1.txt',
      destinationRelativePath: 'release files/子目录/report 1.txt',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
      connectionId: 'conn-1',
      remoteRoot: '/srv/release files',
      destinationRoot: 'C:/Downloads',
      remoteRelativePath: 'README.md',
      destinationRelativePath: 'release files/README.md',
    });
    expect(mocks.success).toHaveBeenCalledOnce();
  });

  it('keeps remote relative paths separate from the local destination root', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_remote_files_recursive') {
        return [{
          relative_path: 'nested\\..\\outside.txt',
          name: 'nested\\..\\outside.txt',
          size: 1,
          modified: null,
          file_type: 'File',
        }];
      }
      if (command === 'download_remote_file_confined') {
        throw new Error('Unsafe remote relative path');
      }
      return undefined;
    });

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/release"
        destPath="C:/Downloads"
        destinationDirectoryName="release"
        onComplete={() => {}}
      />,
    );

    await waitFor(() => expect(mocks.warning).toHaveBeenCalledOnce());
    expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
      connectionId: 'conn-1',
      remoteRoot: '/srv/release',
      destinationRoot: 'C:/Downloads',
      remoteRelativePath: 'nested\\..\\outside.txt',
      destinationRelativePath: 'release/nested\\..\\outside.txt',
    });
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file')).toBe(false);
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it('stops before creating or downloading when enumeration fails', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('permission denied'));

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/root/private"
        destPath="C:/Downloads/private"
        onComplete={() => {}}
      />,
    );

    await waitFor(() => expect(mocks.error).toHaveBeenCalledOnce());
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('list_remote_files_recursive', {
      connectionId: 'conn-1',
      path: '/root/private',
      excludePatterns: [],
    });
  });

  it('cancels before transferring files while enumeration is pending', async () => {
    let resolveEntries: ((entries: unknown[]) => void) | undefined;
    mocks.invoke.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveEntries = resolve;
      }),
    );
    const onComplete = vi.fn();

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/release"
        destPath="C:/Downloads/release"
        onComplete={onComplete}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await act(async () => {
      resolveEntries?.([{
        relative_path: 'late.txt',
        name: 'late.txt',
        size: 1,
        modified: null,
        file_type: 'File',
      }]);
    });

    expect(await screen.findByText('Cancelled')).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('creates directories in ascending depth waves and downloads files with bounded concurrency', async () => {
    const events: string[] = [];
    let fileInFlight = 0;
    let maxFileInFlight = 0;

    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_remote_files_recursive') {
        return [
          { relative_path: 'd1', name: 'd1', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'd2', name: 'd2', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'd1/child', name: 'child', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'd1/child/f1.txt', name: 'f1.txt', size: 10, modified: null, file_type: 'File' },
          { relative_path: 'd1/child/f2.txt', name: 'f2.txt', size: 20, modified: null, file_type: 'File' },
          { relative_path: 'd2/f3.txt', name: 'f3.txt', size: 30, modified: null, file_type: 'File' },
          { relative_path: 'd2/f4.txt', name: 'f4.txt', size: 40, modified: null, file_type: 'File' },
          { relative_path: 'd2/f5.txt', name: 'f5.txt', size: 50, modified: null, file_type: 'File' },
        ];
      }
      if (command === 'create_local_directory_confined') {
        const rel = String(args?.relativePath ?? '');
        events.push(`mkdir:start:${rel}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`mkdir:end:${rel}`);
        return undefined;
      }
      if (command === 'download_remote_file_confined') {
        const rel = String(args?.remoteRelativePath ?? '');
        events.push(`download:start:${rel}`);
        fileInFlight += 1;
        maxFileInFlight = Math.max(maxFileInFlight, fileInFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        fileInFlight -= 1;
        events.push(`download:end:${rel}`);
        return { success: true, bytes_transferred: 10 };
      }
      return undefined;
    });

    const onComplete = vi.fn();

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/tree"
        destPath="C:/Downloads"
        destinationDirectoryName="tree"
        onComplete={onComplete}
      />,
    );

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());

    // Parent directories must finish before nested child directory starts
    expect(events.indexOf('mkdir:end:tree/d1')).toBeLessThan(
      events.indexOf('mkdir:start:tree/d1/child'),
    );
    expect(events.indexOf('mkdir:end:tree/d2')).toBeLessThan(
      events.indexOf('mkdir:start:tree/d1/child'),
    );

    // All directories must finish before any file download starts
    const lastDirEnd = Math.max(
      events.indexOf('mkdir:end:tree/d1'),
      events.indexOf('mkdir:end:tree/d2'),
      events.indexOf('mkdir:end:tree/d1/child'),
    );
    const firstDownloadStart = events.findIndex((e) => e.startsWith('download:start:'));
    expect(lastDirEnd).toBeLessThan(firstDownloadStart);

    // File downloads run concurrently up to the default concurrency bound (4)
    expect(maxFileInFlight).toBeGreaterThan(1);
    expect(maxFileInFlight).toBeLessThanOrEqual(4);
    expect(mocks.success).toHaveBeenCalledOnce();
  });

  it('stops dispatching new files when cancelled mid-transfer and sets phase to cancelled', async () => {
    const downloadResolvers: Array<() => void> = [];
    const startedDownloads: string[] = [];

    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_remote_files_recursive') {
        return Array.from({ length: 8 }, (_, idx) => ({
          relative_path: `file-${idx}.txt`,
          name: `file-${idx}.txt`,
          size: 10,
          modified: null,
          file_type: 'File',
        }));
      }
      if (command === 'create_local_directory') {
        return undefined;
      }
      if (command === 'download_remote_file_confined') {
        startedDownloads.push(String(args?.remoteRelativePath ?? ''));
        await new Promise<void>((resolve) => {
          downloadResolvers.push(resolve);
        });
        return { success: true, bytes_transferred: 10 };
      }
      return undefined;
    });

    const onComplete = vi.fn();

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/release"
        destPath="C:/Downloads/release"
        onComplete={onComplete}
      />,
    );

    await waitFor(() => expect(startedDownloads.length).toBe(4));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      downloadResolvers.forEach((resolve) => resolve());
    });

    expect(await screen.findByText('Cancelled')).toBeTruthy();
    expect(startedDownloads.length).toBe(4);
    expect(onComplete).not.toHaveBeenCalled();
  });
});
