import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormField, useFormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { SettingsModal } from '@/components/settings-modal';
import { ConnectionDialog } from '@/components/connection-dialog';
import { DirectoryTransferDialog } from '@/components/directory-transfer-dialog';
import { SyncDialog } from '@/components/sync-dialog';
import { TerminalSearchBar } from '@/components/terminal/terminal-search-bar';
import { FilePanel } from '@/components/file-panel';
import { LogMonitor } from '@/components/log-monitor';
import { IntegratedFileBrowser } from '@/components/integrated-file-browser';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/connection-profiles', () => ({
  ConnectionProfileManager: {
    getProfiles: vi.fn(() => []),
  },
}));

vi.mock('@/lib/connection-storage', () => ({
  ConnectionStorageManager: {
    getValidFolders: vi.fn(() => [{ path: 'All Connections' }, { path: 'Work' }]),
    getConnections: vi.fn(() => []),
  },
}));

beforeAll(() => {
  // jsdom polyfills required by Radix UI primitives (Slider, Select, ResizeObserver)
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

/** Radix Tabs triggers activate on mousedown in jsdom. */
function activateTab(name: string | RegExp) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }));
}

describe('FormField primitive', () => {
  it('binds htmlFor, description, and error with unique IDs across instances', () => {
    render(
      <div>
        <FormField label="Username" description="Your login name" error="Username is required.">
          {(controlProps) => <Input {...controlProps} />}
        </FormField>
        <FormField label="Hostname" description="Server address">
          {(controlProps) => <Input {...controlProps} />}
        </FormField>
      </div>,
    );

    const usernameInput = screen.getByLabelText('Username');
    const hostnameInput = screen.getByLabelText('Hostname');

    expect(usernameInput.id).toBeTruthy();
    expect(hostnameInput.id).toBeTruthy();
    expect(usernameInput.id).not.toBe(hostnameInput.id);

    expect(usernameInput.getAttribute('aria-invalid')).toBe('true');
    const describedBy = usernameInput.getAttribute('aria-describedby') ?? '';
    const descEl = screen.getByText('Your login name');
    const errEl = screen.getByRole('alert');
    expect(errEl.textContent).toBe('Username is required.');
    expect(describedBy).toContain(descEl.id);
    expect(describedBy).toContain(errEl.id);

    expect(hostnameInput.getAttribute('aria-invalid')).toBeNull();
    expect(hostnameInput.getAttribute('aria-describedby')).toBe(screen.getByText('Server address').id);
  });

  it('supports aria-labelledby for non-labelable controls like Slider', () => {
    render(
      <FormField
        label="Font Size: 14px"
        description="Adjust terminal font size"
        labeling="aria-labelledby"
      >
        {(controlProps) => <Slider {...controlProps} value={[14]} min={8} max={32} step={1} />}
      </FormField>,
    );

    const label = screen.getByText('Font Size: 14px');
    expect(label.getAttribute('for')).toBeNull();

    const slider = screen.getByRole('slider', { name: 'Font Size: 14px' });
    expect(slider.getAttribute('aria-labelledby')).toBe(label.id);
    expect(slider.getAttribute('aria-describedby')).toBe(screen.getByText('Adjust terminal font size').id);
  });

  it('supports horizontal orientation and useFormField context', () => {
    function ContextSwitch() {
      const { controlProps } = useFormField();
      return <Switch {...controlProps} checked={false} onCheckedChange={() => {}} />;
    }

    render(
      <FormField orientation="horizontal" label="Auto Reconnect" description="Reconnect automatically">
        <ContextSwitch />
      </FormField>,
    );

    const toggle = screen.getByRole('switch', { name: 'Auto Reconnect' });
    expect(toggle.getAttribute('aria-describedby')).toBe(screen.getByText('Reconnect automatically').id);
  });

  it('forwards required and aria-required="true" and renders an aria-hidden visual marker when required', () => {
    const { container } = render(
      <div>
        <FormField label="Host" required>
          {(controlProps) => <Input {...controlProps} />}
        </FormField>
        <FormField label="Port">
          {(controlProps) => <Input {...controlProps} />}
        </FormField>
      </div>,
    );

    const hostInput = screen.getByLabelText('Host') as HTMLInputElement;
    const portInput = screen.getByLabelText('Port') as HTMLInputElement;

    expect(hostInput.required).toBe(true);
    expect(hostInput.getAttribute('aria-required')).toBe('true');
    expect(portInput.required).toBe(false);
    expect(portInput.getAttribute('aria-required')).toBeNull();

    const asterisks = container.querySelectorAll('span[aria-hidden="true"]');
    expect(asterisks.length).toBe(1);
    expect(asterisks[0].textContent).toBe('*');
  });
});

describe('Slider ARIA forwarding', () => {
  it('preserves distinct Radix range labels when no label override is provided', () => {
    render(<Slider defaultValue={[20, 80]} />);
    expect(screen.getByRole('slider', { name: 'Minimum' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'Maximum' })).toBeTruthy();
  });

  it('forwards aria-label and aria-describedby to SliderPrimitive.Thumb and not Root', () => {
    const { container } = render(
      <div>
        <p id="slider-desc">Volume percentage</p>
        <Slider aria-label="Volume" aria-invalid aria-describedby="slider-desc" value={[50]} min={0} max={100} />
      </div>,
    );

    const root = container.querySelector('[data-slot="slider"]');
    expect(root?.getAttribute('aria-label')).toBeNull();
    expect(root?.getAttribute('aria-describedby')).toBeNull();

    const thumb = screen.getByRole('slider', { name: 'Volume' });
    expect(thumb.getAttribute('aria-describedby')).toBe('slider-desc');
    expect(thumb.getAttribute('aria-invalid')).toBe('true');
    expect(root?.getAttribute('aria-invalid')).toBeNull();
  });
});

describe('SettingsModal accessibility', () => {
  it('exposes localized accessible names across all 7 tabs', () => {
    render(<SettingsModal open={true} onOpenChange={() => {}} />);

    // Terminal tab (default)
    expect(screen.getByRole('combobox', { name: 'Font Family' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Font Size:/ })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Line Height:/ })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Letter Spacing:/ })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Color Theme' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Cursor Style' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Scrollback Lines:/ })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Cursor Blink' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Allow Transparency' })).toBeTruthy();

    // Editor tab
    activateTab('Editor');
    expect(screen.getByRole('combobox', { name: 'Theme' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Font Family' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Font Size:/ })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /Tab Size:/ })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Line Numbers' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Word Wrap' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Highlight Active Line' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Code Folding' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Bracket Matching' })).toBeTruthy();

    // Connection tab
    activateTab('Connection');
    expect(screen.getByRole('combobox', { name: 'Default Protocol' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Connection Timeout:/ })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Keep Alive Interval:/ })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Auto Reconnect' })).toBeTruthy();

    // Security tab
    activateTab('Security');
    expect(screen.getByRole('switch', { name: 'Host Key Verification' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Save Passwords' })).toBeTruthy();
    const autoLockSlider = screen.getByRole('slider', { name: /Auto Lock Timeout:/ });
    expect(autoLockSlider.getAttribute('aria-describedby')).toBeTruthy();

    // Interface tab
    activateTab('Interface');
    expect(screen.getByRole('combobox', { name: 'Application Theme' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Connection Manager' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'System Monitor' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Status Bar' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Enable Notifications' })).toBeTruthy();
    // Panel visibility switches use real <label> elements instead of plain <span>
    expect(screen.getByText('Connection Manager').tagName).toBe('LABEL');

    // Keyboard tab
    activateTab('Keyboard');
    expect(screen.getByLabelText('New Session')).toBeTruthy();
    expect(screen.getByLabelText('Close Session')).toBeTruthy();
    expect(screen.getByLabelText('Next Tab')).toBeTruthy();
    expect(screen.getByLabelText('Previous Tab')).toBeTruthy();

    // Advanced tab
    activateTab('Advanced');
    expect(screen.getByRole('combobox', { name: 'Log Level' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Max Log Size:/ })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Check for Updates' })).toBeTruthy();
    expect(screen.getByLabelText('Update Proxy')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Enable Telemetry' })).toBeTruthy();
  });
});

describe('ConnectionDialog accessibility and validation', () => {
  it('associates a single recoverable private-key error with both alternatives', () => {
    render(<ConnectionDialog open onOpenChange={() => {}} onConnect={() => {}} />);
    for (const [label, value] of [['Connection Name', 'Test'], ['Host', 'example.invalid'], ['Username', 'test']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    activateTab('Auth');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication Method' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Public Key' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    const file = screen.getByLabelText('Private Key File');
    const pem = screen.getByLabelText('Or paste private key (PEM)');
    const error = screen.getByText('Enter the path to your SSH private key file or paste its PEM contents.');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.id).toBeTruthy();
    for (const control of [file, pem]) {
      expect(control.getAttribute('aria-invalid')).toBe('true');
      expect(control.getAttribute('aria-describedby')).toBe(error.id);
    }
    fireEvent.change(pem, { target: { value: 'placeholder' } });
    expect((file as HTMLInputElement).validity.valueMissing).toBe(false);
    expect(file.getAttribute('aria-required')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    for (const control of [file, pem]) {
      expect(control.hasAttribute('aria-describedby')).toBe(false);
    }
  });

  it('labels all controls across tabs and exposes aria-invalid on missing required fields', () => {
    render(
      <ConnectionDialog
        open={true}
        onOpenChange={() => {}}
        onConnect={() => {}}
        editingConnection={null}
      />,
    );

    // Basic tab controls (fixes dangling htmlFor="protocol" and footer folder select)
    const nameInput = screen.getByLabelText('Connection Name');
    const hostInput = screen.getByLabelText('Host');
    const usernameInput = screen.getByLabelText('Username');
    expect(screen.getByRole('combobox', { name: 'Protocol' })).toBeTruthy();
    expect(screen.getByLabelText('Port')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Select folder' })).toBeTruthy();

    // Trigger validation with empty required fields
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(hostInput.getAttribute('aria-invalid')).toBe('true');
    expect(usernameInput.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Connection name is required.')).toBeTruthy();
    expect(screen.getByText('Host is required.')).toBeTruthy();
    expect(screen.getByText('Username is required.')).toBeTruthy();

    // Typing into a field clears its invalid state
    fireEvent.change(nameInput, { target: { value: 'Prod' } });
    expect(nameInput.getAttribute('aria-invalid')).toBeNull();

    // Auth tab
    activateTab(/^Auth/);
    expect(screen.getByRole('combobox', { name: 'Authentication Method' })).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(screen.getByLabelText('Startup command')).toBeTruthy();

    // Proxy tab
    activateTab('Proxy');
    expect(screen.getByRole('combobox', { name: 'Proxy Type' })).toBeTruthy();

    // Advanced tab
    activateTab('Advanced');
    expect(screen.getByRole('switch', { name: 'Enable Compression' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Keep Alive' })).toBeTruthy();
    expect(screen.getByLabelText('Interval (seconds)')).toBeTruthy();
    expect(screen.getByLabelText('Max Count')).toBeTruthy();
  });

  it('switches from connection tab to authentication tab and focuses missing password on submit', async () => {
    render(<ConnectionDialog open onOpenChange={() => {}} onConnect={() => {}} />);

    fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'Prod' } });
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'prod.example.com' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'deploy' } });

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    const passwordInput = await screen.findByLabelText('Password');
    await waitFor(() => {
      expect(document.activeElement).toBe(passwordInput);
    });
    expect(passwordInput.getAttribute('aria-invalid')).toBe('true');
    expect(passwordInput.getAttribute('aria-required')).toBe('true');

    const authTab = screen.getByRole('tab', { name: /Auth/ });
    expect(authTab.getAttribute('data-state')).toBe('active');
    expect(authTab.textContent).toContain('(1 error)');

    expect(screen.getByText('Please fix 1 validation error before connecting.').closest('[role="alert"]')).toBeTruthy();
  });

  it('switches from connection tab to authentication tab and focuses missing private key on submit', async () => {
    render(<ConnectionDialog open onOpenChange={() => {}} onConnect={() => {}} />);

    // Select Public Key auth then return to Connection tab
    activateTab('Auth');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication Method' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Public Key' }), { key: 'Enter' });
    activateTab('Connection');

    fireEvent.change(screen.getByLabelText('Connection Name'), { target: { value: 'Prod' } });
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'prod.example.com' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'deploy' } });

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    const privateKeyInput = await screen.findByLabelText('Private Key File');
    await waitFor(() => {
      expect(document.activeElement).toBe(privateKeyInput);
    });
    expect(privateKeyInput.getAttribute('aria-invalid')).toBe('true');
    expect(privateKeyInput.closest('fieldset')?.querySelector('legend')?.textContent).toMatch(/path or PEM/i);
    expect(privateKeyInput.getAttribute('aria-required')).toBeNull();
  });

  it('exposes required semantics on mandatory fields and omits aria-required on anonymous FTP username', () => {
    const { rerender } = render(<ConnectionDialog open onOpenChange={() => {}} onConnect={() => {}} />);

    expect(screen.getByLabelText('Connection Name').getAttribute('aria-required')).toBe('true');
    expect(screen.getByLabelText('Host').getAttribute('aria-required')).toBe('true');
    expect(screen.getByLabelText('Username').getAttribute('aria-required')).toBe('true');
    expect(screen.getByLabelText('Port').getAttribute('aria-required')).toBeNull();

    // Switch protocol to FTP and authMethod to Anonymous
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Protocol' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'FTP' }), { key: 'Enter' });
    activateTab('Auth');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Authentication Method' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Anonymous' }), { key: 'Enter' });
    activateTab('Connection');

    expect(screen.getByLabelText('Username').getAttribute('aria-required')).toBeNull();
    expect((screen.getByLabelText('Username') as HTMLInputElement).required).toBe(false);

    // Reopening resets activeTab to connection
    activateTab('Auth');
    expect(screen.getByRole('tab', { name: 'Auth' }).getAttribute('data-state')).toBe('active');
    rerender(<ConnectionDialog open={false} onOpenChange={() => {}} onConnect={() => {}} />);
    rerender(<ConnectionDialog open onOpenChange={() => {}} onConnect={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Connection' }).getAttribute('data-state')).toBe('active');
  });
});

describe('SyncDialog accessibility', () => {
  it('labels configuration controls and per-row checkboxes with entry paths', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_local_files_recursive') {
        return [
          {
            relative_path: 'nested/report.txt',
            name: 'report.txt',
            size: 120,
            modified: null,
            file_type: 'File',
          },
        ];
      }
      if (command === 'list_remote_files_recursive') {
        return [];
      }
      return undefined;
    });

    render(
      <SyncDialog
        open={true}
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="/local/dir"
        remotePath="/remote/dir"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const descriptionEl = document.getElementById(describedBy!);
    expect(descriptionEl?.textContent).toBe(
      'Compare and synchronize directories between local and remote systems.',
    );

    expect(screen.getByRole('combobox', { name: 'Direction' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Compare by' })).toBeTruthy();
    expect(screen.getByLabelText('Exclude')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));

    const rowCheckbox = await screen.findByRole('checkbox', {
      name: 'Select nested/report.txt',
    });
    expect(rowCheckbox).toBeTruthy();
  });
});

describe('DirectoryTransferDialog accessibility', () => {
  it('links DialogDescription via aria-describedby for upload and download transfers', async () => {
    mocks.invoke.mockResolvedValue([]);

    const { rerender } = render(
      <DirectoryTransferDialog
        open={true}
        onOpenChange={() => {}}
        direction="upload"
        connectionId="conn-1"
        sourcePath="/local/project"
        destPath="/remote/project"
      />,
    );

    const uploadDialog = screen.getByRole('dialog');
    const uploadDescId = uploadDialog.getAttribute('aria-describedby');
    expect(uploadDescId).toBeTruthy();
    expect(document.getElementById(uploadDescId!)?.textContent).toBe(
      'Upload files and subdirectories from the local folder to the remote host.',
    );

    rerender(
      <DirectoryTransferDialog
        open={true}
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/remote/project"
        destPath="/local/project"
      />,
    );

    const downloadDialog = screen.getByRole('dialog');
    const downloadDescId = downloadDialog.getAttribute('aria-describedby');
    expect(downloadDescId).toBeTruthy();
    expect(document.getElementById(downloadDescId!)?.textContent).toBe(
      'Download files and subdirectories from the remote host to the local folder.',
    );
  });
});

describe('Compact toolbar and inline controls accessibility', () => {
  it('TerminalSearchBar search input has a localized accessible name', () => {
    const fakeAddon = { findNext: vi.fn(), findPrevious: vi.fn() } as never;
    render(
      <TerminalSearchBar
        searchAddon={fakeAddon}
        visible={true}
        focusTrigger={1}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole('textbox', { name: 'Find in terminal...' })).toBeTruthy();
  });

  it('FilePanel filter input has a localized accessible name', async () => {
    render(
      <FilePanel
        side="local"
        initialPath="/tmp"
        onLoadDirectory={async () => []}
        onCreateDirectory={async () => {}}
        onDelete={async () => {}}
        onRename={async () => {}}
        onTransfer={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Filter files' })).toBeTruthy();
    });
  });

  it('LogMonitor selector and search controls all have localized accessible names', async () => {
    mocks.invoke.mockResolvedValue([]);

    render(<LogMonitor connectionId="conn-1" />);

    expect(screen.getByRole('combobox', { name: 'Log source' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Search logs' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Number of log lines' })).toBeTruthy();

    // Open custom path input via the '+' button
    const buttons = screen.getAllByRole('button');
    // Click the second icon button (Add custom path)
    fireEvent.click(buttons[1]);
    expect(await screen.findByRole('textbox', { name: 'Add custom log path' })).toBeTruthy();
  });

  it('IntegratedFileBrowser search and inline path inputs have localized accessible names', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'sftp_list_files') {
        return {
          success: true,
          files: [
            {
              name: 'readme.md',
              path: '/home/user/readme.md',
              is_dir: false,
              size: 42,
              modified: '2026-01-01T00:00:00Z',
              permissions: '-rw-r--r--',
              owner: 'user',
              group: 'user',
            },
          ],
        };
      }
      return { success: true };
    });

    render(
      <IntegratedFileBrowser
        connectionId="conn-1"
        isConnected={true}
        connectionName="Test Server"
      />,
    );

    expect(screen.getByRole('textbox', { name: 'Search files...' })).toBeTruthy();

    // Native Edit path control replaces the previous clickable container.
    fireEvent.click(screen.getByRole('button', { name: 'Edit path' }));
    expect(await screen.findByRole('textbox', { name: 'Directory path' })).toBeTruthy();
  });
});
