import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncDialog } from '../components/sync-dialog';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../components/ui/select', () => ({
  Select: ({ children, onValueChange }: { children: React.ReactNode; onValueChange: (value: string) => void }) => (
    <div>
      <button onClick={() => onValueChange('remote-to-local')}>Set remote to local</button>
      {children}
    </div>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));

describe('SyncDialog remote downloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_local_files_recursive') {
        return [{
          relative_path: 'nested/report.txt',
          name: 'report.txt',
          size: 1,
          modified: null,
          file_type: 'File',
        }];
      }
      if (command === 'list_remote_files_recursive') {
        return [{
          relative_path: 'nested/report.txt',
          name: 'report.txt',
          size: 12,
          modified: null,
          file_type: 'File',
        }];
      }
      if (command === 'download_remote_file_confined') return { success: true };
      return undefined;
    });
  });

  afterEach(cleanup);

  it('keeps the remote relative path separate from the local root', async () => {
    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="C:/Downloads/release"
        remotePath="/srv/release"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={() => {}}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'Set remote to local' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sync (1 items)' }));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('download_remote_file_confined', {
        connectionId: 'conn-1',
        remoteRoot: '/srv/release',
        destinationRoot: 'C:/Downloads/release',
        remoteRelativePath: 'nested/report.txt',
        destinationRelativePath: 'nested/report.txt',
      });
    });
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'download_remote_file')).toBe(false);
  });

  it('creates dirs in ascending depth waves, transfers files concurrently, and deletes deepest remote items first', async () => {
    const events: string[] = [];
    let uploadInFlight = 0;
    let maxUploadInFlight = 0;

    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_local_files_recursive') {
        return [
          { relative_path: 'a', name: 'a', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'b', name: 'b', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'a/sub', name: 'sub', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'a/sub/f1.txt', name: 'f1.txt', size: 10, modified: null, file_type: 'File' },
          { relative_path: 'a/sub/f2.txt', name: 'f2.txt', size: 20, modified: null, file_type: 'File' },
          { relative_path: 'b/f3.txt', name: 'f3.txt', size: 30, modified: null, file_type: 'File' },
          { relative_path: 'b/f4.txt', name: 'f4.txt', size: 40, modified: null, file_type: 'File' },
          { relative_path: 'b/f5.txt', name: 'f5.txt', size: 50, modified: null, file_type: 'File' },
        ];
      }
      if (command === 'list_remote_files_recursive') {
        return [
          { relative_path: 'old', name: 'old', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'old/nested', name: 'nested', size: 0, modified: null, file_type: 'Directory' },
          { relative_path: 'old/nested/stale.txt', name: 'stale.txt', size: 5, modified: null, file_type: 'File' },
        ];
      }
      if (command === 'upload_remote_file') {
        const remotePath = String(args?.remotePath ?? '');
        events.push(`upload:start:${remotePath}`);
        uploadInFlight += 1;
        maxUploadInFlight = Math.max(maxUploadInFlight, uploadInFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        uploadInFlight -= 1;
        events.push(`upload:end:${remotePath}`);
        return { success: true };
      }
      return undefined;
    });

    const onCreateRemoteDir = vi.fn(async (path: string) => {
      events.push(`mkdir:start:${path}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(`mkdir:end:${path}`);
    });
    const onDeleteRemoteItem = vi.fn(async (path: string) => {
      events.push(`delete:start:${path}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(`delete:end:${path}`);
    });
    const onSyncComplete = vi.fn();

    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="/local/proj"
        remotePath="/remote/proj"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={onCreateRemoteDir}
        onDeleteRemoteItem={onDeleteRemoteItem}
        onSyncComplete={onSyncComplete}
      />,
    );

    // Enable deleteExtra so remote-only items are scheduled for deletion
    const switches = screen.getAllByRole('switch');
    // Second switch is deleteExtra (first is recursive)
    fireEvent.click(switches[1]);

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sync \(11 items\)/ }));

    await waitFor(() => expect(onSyncComplete).toHaveBeenCalledOnce());

    // Parent dirs must finish before child dir starts
    expect(events.indexOf('mkdir:end:/remote/proj/a')).toBeLessThan(
      events.indexOf('mkdir:start:/remote/proj/a/sub'),
    );
    expect(events.indexOf('mkdir:end:/remote/proj/b')).toBeLessThan(
      events.indexOf('mkdir:start:/remote/proj/a/sub'),
    );

    // All dirs must finish before any upload starts
    const lastMkdirEnd = Math.max(
      events.indexOf('mkdir:end:/remote/proj/a'),
      events.indexOf('mkdir:end:/remote/proj/b'),
      events.indexOf('mkdir:end:/remote/proj/a/sub'),
    );
    const firstUploadStart = events.findIndex((e) => e.startsWith('upload:start:'));
    expect(lastMkdirEnd).toBeLessThan(firstUploadStart);

    // Uploads must run concurrently (bounded by 4)
    expect(maxUploadInFlight).toBeGreaterThan(1);
    expect(maxUploadInFlight).toBeLessThanOrEqual(4);

    // Remote deletions must run deepest-first: old/nested/stale.txt -> old/nested -> old
    expect(events.indexOf('delete:end:/remote/proj/old/nested/stale.txt')).toBeLessThan(
      events.indexOf('delete:start:/remote/proj/old/nested'),
    );
    expect(events.indexOf('delete:end:/remote/proj/old/nested')).toBeLessThan(
      events.indexOf('delete:start:/remote/proj/old'),
    );
  });

  it('cancels active sync transfers and stops dispatching queued items', async () => {
    const uploadResolvers: Array<() => void> = [];
    const startedUploads: string[] = [];

    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_local_files_recursive') {
        return Array.from({ length: 8 }, (_, idx) => ({
          relative_path: `file-${idx}.txt`,
          name: `file-${idx}.txt`,
          size: 10,
          modified: null,
          file_type: 'File',
        }));
      }
      if (command === 'list_remote_files_recursive') {
        return [];
      }
      if (command === 'upload_remote_file') {
        startedUploads.push(String(args?.remotePath ?? ''));
        await new Promise<void>((resolve) => {
          uploadResolvers.push(resolve);
        });
        return { success: true };
      }
      return undefined;
    });

    const onSyncComplete = vi.fn();

    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="/local/proj"
        remotePath="/remote/proj"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={onSyncComplete}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    fireEvent.click(await screen.findByRole('button', { name: /Sync \(8 items\)/ }));

    // Wait for first bounded batch (4 files) to be in flight
    await waitFor(() => expect(startedUploads.length).toBe(4));

    // Click Cancel while transfers are in flight
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    uploadResolvers.forEach((resolve) => resolve());

    await waitFor(() => {
      // Should not dispatch the remaining 4 queued files
      expect(startedUploads.length).toBe(4);
    });
    expect(onSyncComplete).not.toHaveBeenCalled();
  });
});
