import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { PasswordInput } from './ui/password-input';
import { Label } from './ui/label';
import { FormField } from './ui/form-field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

import { Switch } from './ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';

import { Separator } from './ui/separator';
import { ConnectionProfileManager, type ConnectionProfile } from '../lib/connection-profiles';
import { ConnectionStorageManager } from '../lib/connection-storage';
import { folderPathFromArg } from '../lib/connection-folder';
import { buildTransportInvokeFields } from '../lib/connection-transport-settings';
import { encryptConnectionSecrets } from '../lib/secrets';
import { toast } from 'sonner';
import {
  AlertCircle,
  Server,
  Shield,
  Key,
  Network,
  Terminal as TerminalIcon,
  Monitor,
} from 'lucide-react';
import { getDefaultPort, getAuthMethods, getHiddenFields, isDesktopProtocol, isProtocolImplemented, isRdpProtocol } from '@/lib/protocol-config';

interface ConnectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnect: (config: ConnectionConfig) => void;
  onSave?: (config: ConnectionConfig) => void | Promise<void>;
  editingConnection?: ConnectionConfig | null;
  initialFolder?: string;
}

export interface ConnectionConfig {
  id?: string;
  name: string;
  protocol: 'SSH' | 'Telnet' | 'Raw' | 'Serial' | 'SFTP' | 'FTP' | 'RDP' | 'VNC';
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey' | 'keyboard-interactive' | 'anonymous';
  password?: string;
  privateKeyPath?: string;
  privateKeyData?: string;
  passphrase?: string;
  startupCommand?: string;

  // Advanced options
  proxyType?: 'none' | 'http' | 'socks4' | 'socks5';
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;

  // FTP specific
  ftpsEnabled?: boolean;

  // SSH specific
  compression?: boolean;
  keepAlive?: boolean;
  keepAliveInterval?: number;
  serverAliveCountMax?: number;

  // RDP specific
  domain?: string;
  rdpResolution?: '1024x768' | '1280x720' | '1920x1080' | 'fit';

  // VNC specific
  vncColorDepth?: '24' | '16' | '8';
}

/**
 * Merge form overrides on top of defaults, falling back to the default when a
 * field is `undefined`. Historical connections saved before advanced/proxy
 * fields were persisted have no such values — without this fallback their edit
 * dialog would show blank controls instead of the defaults used for new ones.
 */
function mergeWithDefaults(defaults: ConnectionConfig, overrides: ConnectionConfig): ConnectionConfig {
  const merged: ConnectionConfig = { ...defaults, ...overrides };
  const mergedRecord = merged as unknown as Record<string, unknown>;
  for (const key of Object.keys(defaults) as Array<keyof ConnectionConfig>) {
    if (mergedRecord[key] === undefined) {
      mergedRecord[key] = defaults[key];
    }
  }
  return merged;
}

export function ConnectionDialog({
  open,
  onOpenChange,
  onConnect,
  onSave,
  editingConnection,
  initialFolder
}: ConnectionDialogProps) {
  const defaultConfig: ConnectionConfig = {
    name: '',
    protocol: 'SSH',
    host: '',
    port: 22,
    username: '',
    authMethod: 'password',
    password: '',
    privateKeyPath: '',
    privateKeyData: '',
    passphrase: '',
    startupCommand: '',
    proxyType: 'none',
    proxyHost: '',
    proxyPort: 8080,
    proxyUsername: '',
    proxyPassword: '',
    compression: true,
    keepAlive: true,
    keepAliveInterval: 60,
    serverAliveCountMax: 3
  };

  const [config, setConfig] = useState<ConnectionConfig>(defaultConfig);

  // Track number input display values separately from config to allow
  // the field to be empty while editing — React controlled inputs need
  // value="" to render empty, but ConnectionConfig uses strict number types.
  const initialDisplayValues = {
    port: 22 as number | '',
    proxyPort: 8080 as number | '',
    keepAliveInterval: 60 as number | '',
    serverAliveCountMax: 3 as number | '',
  };
  const [displayValues, setDisplayValues] = useState(initialDisplayValues);

  /** Handle onChange for a controlled number input that must allow empty. */
  const handleNumberInput = (
    field: keyof typeof initialDisplayValues,
    rawValue: string,
    onValid: (n: number) => void,
  ) => {
    if (rawValue === '') {
      setDisplayValues(prev => ({ ...prev, [field]: '' }));
      return;
    }
    const parsed = parseInt(rawValue, 10);
    if (!Number.isNaN(parsed)) {
      setDisplayValues(prev => ({ ...prev, [field]: parsed }));
      onValid(parsed);
    }
  };

  /** Sync display values when the form re-opens with new data. */
  const syncDisplayValues = (config_: typeof initialDisplayValues) => {
    setDisplayValues(config_);
  };

  const [isConnecting, setIsConnecting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const privateKeyErrorId = React.useId();
  type ConnectionDialogTab = 'connection' | 'authentication' | 'proxy' | 'advanced';
  type ValidationField = 'name' | 'host' | 'username' | 'password' | 'privateKey';
  const [activeTab, setActiveTab] = useState<ConnectionDialogTab>('connection');
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<ValidationField, string>>
  >({});
  const [pendingFocusField, setPendingFocusField] = useState<{
    field: ValidationField;
    seq: number;
  } | null>(null);
  const pendingFocusRef = useRef<ValidationField | null>(null);
  const fieldInputRefs = useRef<Record<ValidationField, HTMLInputElement | null>>({
    name: null,
    host: null,
    username: null,
    password: null,
    privateKey: null,
  });
  const registerFieldRef = (field: ValidationField) => (node: HTMLInputElement | null) => {
    fieldInputRefs.current[field] = node;
    if (node && pendingFocusRef.current === field) {
      pendingFocusRef.current = null;
      node.focus();
    }
  };
  const [_savedProfiles, setSavedProfiles] = useState<ConnectionProfile[]>([]);
  const [_showSaveProfile, setShowSaveProfile] = useState(false);
  const [saveAsConnection, setSaveAsConnection] = useState(true);
  const { t } = useTranslation();
  const [connectionFolder, setConnectionFolder] = useState('All Connections');
  const [availableFolders, setAvailableFolders] = useState<string[]>([]);
  const connectionIdRef = useRef<string | null>(null);
  const cancelRequestedRef = useRef(false);

  const requiresUsername = config.authMethod !== 'anonymous' && config.protocol !== 'VNC';
  const connectionErrorCount = (['name', 'host', 'username'] as const).filter((field) =>
    Boolean(fieldErrors[field]),
  ).length;
  const authErrorCount = (['password', 'privateKey'] as const).filter((field) =>
    Boolean(fieldErrors[field]),
  ).length;
  const totalErrorCount = connectionErrorCount + authErrorCount;

  // Reset connection state and load saved profiles when dialog opens/closes
  useEffect(() => {
    if (open) {
      // Reset connection state when dialog opens
      resetConnectionState();
      setActiveTab('connection');
      setFieldErrors({});
      pendingFocusRef.current = null;
      setPendingFocusField(null);

      setSavedProfiles(ConnectionProfileManager.getProfiles());

      // Load only valid folders from connection manager (excludes orphaned/deleted folders)
      const folders = ConnectionStorageManager.getValidFolders();
      const folderPaths = folders.map(f => f.path).sort();
      setAvailableFolders(folderPaths);

      // Only a real non-empty string is a folder. Direct onClick wiring can
      // otherwise leak a MouseEvent into this prop.
      const presetFolder = folderPathFromArg(initialFolder);
      if (presetFolder && !editingConnection) {
        setConnectionFolder(presetFolder);
      }

      // Load editing connection data into config when dialog opens.
      // mergeWithDefaults falls back to defaultConfig for fields a historical
      // connection never stored (advanced/proxy options), matching the
      // pre-filled values a new connection gets.
      if (editingConnection) {
        setConfig(mergeWithDefaults(defaultConfig, editingConnection));
        syncDisplayValues({
          port: editingConnection.port ?? 22,
          proxyPort: editingConnection.proxyPort ?? 8080,
          keepAliveInterval: editingConnection.keepAliveInterval ?? 60,
          serverAliveCountMax: editingConnection.serverAliveCountMax ?? 3,
        });
        // When editing, don't show "save as connection" since it already exists
        setSaveAsConnection(false);
      } else {
        // Reset to defaults for new connection
        setConfig(defaultConfig);
        setSaveAsConnection(true);
        syncDisplayValues(initialDisplayValues);
      }
    } else {
      // Reset connection state when dialog closes
      resetConnectionState();
      setFieldErrors({});
      pendingFocusRef.current = null;
      setPendingFocusField(null);
    }
  }, [open, editingConnection, initialFolder]);

  // Focus the first invalid control if it is already mounted (e.g. same-tab validation error).
  // When switching tabs, Radix Presence may mount the panel on a follow-up render, which is
  // handled deterministically by `registerFieldRef` as soon as the input mounts.
  useEffect(() => {
    if (!open || !pendingFocusField) return;
    const fieldTab: ConnectionDialogTab =
      pendingFocusField.field === 'password' || pendingFocusField.field === 'privateKey'
        ? 'authentication'
        : 'connection';
    if (activeTab !== fieldTab) return;

    const targetEl = fieldInputRefs.current[pendingFocusField.field];
    if (targetEl) {
      pendingFocusRef.current = null;
      targetEl.focus();
      setPendingFocusField(null);
    }
  }, [open, activeTab, pendingFocusField]);

  const _handleSaveProfile = () => {
    try {
      const profile = ConnectionProfileManager.saveProfile({
        name: config.name,
        host: config.host,
        port: config.port,
        username: config.username,
        authMethod: config.authMethod === 'publickey' ? 'key' : 'password',
        password: config.password,
        privateKey: config.privateKeyPath,
      });
      setSavedProfiles(ConnectionProfileManager.getProfiles());
      toast.success(t('connectionDialog.toast.savedProfile', { name: profile.name }));
      setShowSaveProfile(false);
    } catch (_error) {
      toast.error(t('connectionDialog.toast.failedToSaveProfile'));
    }
  };

  const _handleLoadProfile = (profile: ConnectionProfile) => {
    setConfig({
      ...config,
      name: profile.name,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      authMethod: profile.authMethod === 'key' ? 'publickey' : 'password',
      password: profile.password,
      privateKeyPath: profile.privateKey,
    });
    toast.success(t('connectionDialog.toast.loadedProfile', { name: profile.name }));
  };

  const _handleDeleteProfile = (id: string) => {
    if (ConnectionProfileManager.deleteProfile(id)) {
      setSavedProfiles(ConnectionProfileManager.getProfiles());
      toast.success(t('connectionDialog.toast.profileDeleted'));
    }
  };

  const _handleToggleFavorite = (id: string) => {
    const profile = ConnectionProfileManager.getProfile(id);
    if (profile) {
      ConnectionProfileManager.updateProfile(id, { favorite: !profile.favorite });
      setSavedProfiles(ConnectionProfileManager.getProfiles());
    }
  };

  function resetConnectionState() {
    setIsConnecting(false);
    setIsCancelling(false);
    connectionIdRef.current = null;
    cancelRequestedRef.current = false;
  }

  const handleConnect = async () => {
    if (isConnecting) {
      return;
    }

    setIsConnecting(true);
    setIsCancelling(false);
    cancelRequestedRef.current = false;
    const connectionId = editingConnection?.id || `connection-${Date.now()}`;
    connectionIdRef.current = connectionId;

    // Validate all required fields across connection and authentication tabs in a single pass.
    const nextErrors: Partial<Record<ValidationField, string>> = {};
    if (!config.name.trim()) {
      nextErrors.name = t('connectionDialog.error.connectionNameRequired');
    }
    if (!config.host.trim()) {
      nextErrors.host = t('connectionDialog.error.hostRequired');
    }
    if (requiresUsername && !config.username.trim()) {
      nextErrors.username = t('connectionDialog.error.usernameRequired');
    }
    if (config.authMethod === 'password' && !config.password) {
      nextErrors.password = t('connectionDialog.toast.passwordRequiredDesc');
    }
    if (config.authMethod === 'publickey' && !config.privateKeyPath && !config.privateKeyData) {
      nextErrors.privateKey = t('connectionDialog.toast.privateKeyRequiredDesc');
    }

    const fieldOrder: ValidationField[] = ['name', 'host', 'username', 'password', 'privateKey'];
    const firstInvalidField = fieldOrder.find((field) => Boolean(nextErrors[field]));

    if (firstInvalidField) {
      const targetTab: ConnectionDialogTab =
        firstInvalidField === 'password' || firstInvalidField === 'privateKey'
          ? 'authentication'
          : 'connection';

      setFieldErrors(nextErrors);
      pendingFocusRef.current = firstInvalidField;
      setActiveTab(targetTab);
      setPendingFocusField((prev) => ({
        field: firstInvalidField,
        seq: (prev?.seq ?? 0) + 1,
      }));

      if (nextErrors.name || nextErrors.host || nextErrors.username) {
        toast.error(t('connectionDialog.toast.missingFields'), {
          description: requiresUsername
            ? t('connectionDialog.toast.missingFieldsDesc')
            : t('connectionDialog.toast.missingFieldsNoUsernameDesc'),
        });
      } else if (nextErrors.password) {
        toast.error(t('connectionDialog.toast.passwordRequired'), {
          description: t('connectionDialog.toast.passwordRequiredDesc'),
        });
      } else if (nextErrors.privateKey) {
        toast.error(t('connectionDialog.toast.privateKeyRequired'), {
          description: t('connectionDialog.toast.privateKeyRequiredDesc'),
        });
      }
      resetConnectionState();
      return;
    }

    setFieldErrors({});
    pendingFocusRef.current = null;
    setPendingFocusField(null);

    if (!isProtocolImplemented(config.protocol)) {
      if (isRdpProtocol(config.protocol)) {
        toast.error(t('app.rdpDisabled'), {
          description: t('app.rdpDisabledDesc'),
        });
      } else {
        toast.error(t('app.protocolUnavailable', { protocol: config.protocol || t('app.unknownProtocol') }), {
          description: t('app.protocolUnavailableDesc'),
        });
      }
      resetConnectionState();
      return;
    }

    // For SFTP/FTP/VNC protocols, delegate connection to App.tsx (via onConnect)
    // which calls the appropriate Tauri commands.
    const isSftpOrFtp = config.protocol === 'SFTP' || config.protocol === 'FTP';
    const isDesktop = config.protocol === 'RDP' || config.protocol === 'VNC';

    if (isSftpOrFtp || isDesktop) {
      try {
        const secretsForStorage = await encryptConnectionSecrets({
          password: config.password,
          passphrase: config.passphrase,
          privateKeyData: config.privateKeyData,
          proxyPassword: config.proxyPassword,
        });

        // Save connection if requested
        if (editingConnection?.id) {
          ConnectionStorageManager.updateConnection(editingConnection.id, {
            name: config.name,
            host: config.host,
            port: config.port || (config.protocol === 'FTP' ? 21 : config.protocol === 'RDP' ? 3389 : config.protocol === 'VNC' ? 5900 : 22),
            username: config.username,
            protocol: config.protocol,
            authMethod: config.authMethod,
            password: secretsForStorage.password,
            privateKeyPath: config.privateKeyPath,
            privateKeyData: secretsForStorage.privateKeyData,
            passphrase: secretsForStorage.passphrase,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            proxyPassword: secretsForStorage.proxyPassword,
            startupCommand: config.startupCommand,
            ftpsEnabled: config.ftpsEnabled,
            compression: config.compression,
            keepAlive: config.keepAlive,
            keepAliveInterval: config.keepAliveInterval,
            serverAliveCountMax: config.serverAliveCountMax,
            domain: config.domain,
            rdpResolution: config.rdpResolution,
            vncColorDepth: config.vncColorDepth,
            lastConnected: new Date().toISOString(),
          });
        } else if (saveAsConnection) {
          ConnectionStorageManager.saveConnectionWithId(connectionId, {
            name: config.name,
            host: config.host,
            port: config.port || (config.protocol === 'FTP' ? 21 : config.protocol === 'RDP' ? 3389 : config.protocol === 'VNC' ? 5900 : 22),
            username: config.username,
            protocol: config.protocol,
            folder: connectionFolder,
            authMethod: config.authMethod,
            password: secretsForStorage.password,
            privateKeyPath: config.privateKeyPath,
            privateKeyData: secretsForStorage.privateKeyData,
            passphrase: secretsForStorage.passphrase,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            proxyPassword: secretsForStorage.proxyPassword,
            startupCommand: config.startupCommand,
            ftpsEnabled: config.ftpsEnabled,
            compression: config.compression,
            keepAlive: config.keepAlive,
            keepAliveInterval: config.keepAliveInterval,
            serverAliveCountMax: config.serverAliveCountMax,
            domain: config.domain,
            rdpResolution: config.rdpResolution,
            vncColorDepth: config.vncColorDepth,
          });
        }

        // Delegate actual connection to App.tsx handler
        onConnect({ ...config, id: connectionId });
        onOpenChange(false);

        if (!editingConnection) {
          setConfig(defaultConfig);
        }
      } finally {
        resetConnectionState();
      }
      return;
    }

    // SSH / Telnet / Raw / Serial — connect via ssh_connect
    // Save connection config FIRST (consistent with SFTP/FTP/Desktop),
    // so the config is preserved even if the remote server is temporarily unreachable.
    if (editingConnection?.id) {
      const secretsForStorage = await encryptConnectionSecrets({
        password: config.password,
        passphrase: config.passphrase,
        privateKeyData: config.privateKeyData,
        proxyPassword: config.proxyPassword,
      });
      ConnectionStorageManager.updateConnection(editingConnection.id, {
        name: config.name,
        host: config.host,
        port: config.port || 22,
        username: config.username,
        protocol: config.protocol,
        authMethod: config.authMethod,
        password: secretsForStorage.password,
        privateKeyPath: config.privateKeyPath,
        privateKeyData: secretsForStorage.privateKeyData,
        passphrase: secretsForStorage.passphrase,
        proxyType: config.proxyType,
        proxyHost: config.proxyHost,
        proxyPort: config.proxyPort,
        proxyUsername: config.proxyUsername,
        proxyPassword: secretsForStorage.proxyPassword,
        compression: config.compression,
        keepAlive: config.keepAlive,
        keepAliveInterval: config.keepAliveInterval,
        serverAliveCountMax: config.serverAliveCountMax,
        lastConnected: new Date().toISOString(),
      });
    } else if (saveAsConnection) {
      const secretsForStorage = await encryptConnectionSecrets({
        password: config.password,
        passphrase: config.passphrase,
        privateKeyData: config.privateKeyData,
        proxyPassword: config.proxyPassword,
      });
      ConnectionStorageManager.saveConnectionWithId(connectionId, {
        name: config.name,
        host: config.host,
        port: config.port || 22,
        username: config.username,
        protocol: config.protocol,
        folder: connectionFolder,
        authMethod: config.authMethod,
        password: secretsForStorage.password,
        privateKeyPath: config.privateKeyPath,
        privateKeyData: secretsForStorage.privateKeyData,
        passphrase: secretsForStorage.passphrase,
        proxyType: config.proxyType,
        proxyHost: config.proxyHost,
        proxyPort: config.proxyPort,
        proxyUsername: config.proxyUsername,
        proxyPassword: secretsForStorage.proxyPassword,
        compression: config.compression,
        keepAlive: config.keepAlive,
        keepAliveInterval: config.keepAliveInterval,
        serverAliveCountMax: config.serverAliveCountMax,
      });
    }

    try {
      const result = await invoke<{ success: boolean; error?: string }>(
        'ssh_connect',
        {
          request: {
            connection_id: connectionId,
            host: config.host,
            port: config.port || 22,
            username: config.username,
            auth_method: config.authMethod || 'password',
            password: config.password || '',
            key_path: config.privateKeyPath || null,
            key_data: config.privateKeyData || null,
            passphrase: config.passphrase || null,
            ...buildTransportInvokeFields(),
            proxy_type: config.proxyType && config.proxyType !== 'none' ? config.proxyType : null,
            proxy_host: config.proxyHost || null,
            proxy_port: config.proxyPort || null,
            proxy_username: config.proxyUsername || null,
            proxy_password: config.proxyPassword || null,
            startup_command: config.startupCommand || null,
          }
        }
      );

      if (result.success) {
        const secretsForStorage = await encryptConnectionSecrets({
          password: config.password,
          passphrase: config.passphrase,
          privateKeyData: config.privateKeyData,
          proxyPassword: config.proxyPassword,
        });
        // Save or update connection based on whether we're editing or creating new
        if (editingConnection?.id) {
          // Update existing connection with new connection details
          ConnectionStorageManager.updateConnection(editingConnection.id, {
            name: config.name,
            host: config.host,
            port: config.port || 22,
            username: config.username,
            protocol: config.protocol,
            authMethod: config.authMethod,
            password: secretsForStorage.password,
            privateKeyPath: config.privateKeyPath,
            privateKeyData: secretsForStorage.privateKeyData,
            passphrase: secretsForStorage.passphrase,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            proxyPassword: secretsForStorage.proxyPassword,
            startupCommand: config.startupCommand,
            lastConnected: new Date().toISOString(),
          });
        } else if (saveAsConnection) {
          // Save new connection with the same ID used for the SSH connection
          // This ensures the tab ID matches the connection ID in storage
          ConnectionStorageManager.saveConnectionWithId(connectionId, {
            name: config.name,
            host: config.host,
            port: config.port || 22,
            username: config.username,
            protocol: config.protocol,
            folder: connectionFolder,
            authMethod: config.authMethod,
            password: secretsForStorage.password,
            privateKeyPath: config.privateKeyPath,
            privateKeyData: secretsForStorage.privateKeyData,
            passphrase: secretsForStorage.passphrase,
            proxyType: config.proxyType,
            proxyHost: config.proxyHost,
            proxyPort: config.proxyPort,
            proxyUsername: config.proxyUsername,
            proxyPassword: secretsForStorage.proxyPassword,
            startupCommand: config.startupCommand,
          });
        }

        onConnect({
          ...config,
          id: connectionId
        });
        if (!editingConnection) {
          setConfig(defaultConfig);
        }
      } else {
        // Connection failed — config was already saved above, user can retry from sidebar
        console.error('Connection failed:', result.error);
        if (cancelRequestedRef.current && result.error?.toLowerCase().includes('cancelled')) {
          toast.info(t('connectionDialog.toast.connectionCancelled'));
        } else {
          toast.error(t('connectionDialog.toast.connectionFailed'), {
            description: result.error || t('connectionDialog.toast.connectionFailedDesc'),
            duration: 5000,
          });
        }
      }
    } catch (error) {
      console.error('Connection error:', error);
      if (cancelRequestedRef.current) {
        toast.info(t('connectionDialog.toast.connectionCancelled'));
      } else {
        toast.error(t('connectionDialog.toast.connectionError'), {
          description: error instanceof Error ? error.message : t('connectionDialog.toast.connectionErrorDesc'),
          duration: 5000,
        });
      }
    } finally {
      // Close dialog — config was already saved above
      onOpenChange(false);
      if (!editingConnection) {
        setConfig(defaultConfig);
      }
      resetConnectionState();
    }

  }

const handleCancelConnectionAttempt = async () => {
    if (!isConnecting) {
      onOpenChange(false);
      return;
    }

    if (isCancelling) {
      return;
    }

    const connectionId = connectionIdRef.current;
    if (!connectionId) {
      resetConnectionState();
      return;
    }

    cancelRequestedRef.current = true;
    setIsCancelling(true);

    try {
      const response = await invoke<{ success: boolean; error?: string }>('ssh_cancel_connect', {
        connection_id: connectionId
      });
      if (response.success) {
        toast.info(t('connectionDialog.toast.connectionCancelled'));
      }
      // Whether successful or not, we want to reset the state
      // The user clicked cancel, so we should stop the "connecting" state
    } catch (error) {
      console.error('Failed to cancel connection:', error);
      // Don't show error toast - user just wants to stop, we'll reset the state
    } finally {
      // Always reset the state when user requests cancel
      resetConnectionState();
    }
  };

  const handleSave = async () => {
    if (!editingConnection?.id) return;

    try {
      const secretsForStorage = await encryptConnectionSecrets({
        password: config.password,
        passphrase: config.passphrase,
        privateKeyData: config.privateKeyData,
        proxyPassword: config.proxyPassword,
      });

      // Save updated connection to storage
      ConnectionStorageManager.updateConnection(editingConnection.id, {
        name: config.name,
        host: config.host,
        port: config.port || 22,
        username: config.username,
        protocol: config.protocol,
        authMethod: config.authMethod,
        password: secretsForStorage.password,
        privateKeyPath: config.privateKeyPath,
        privateKeyData: secretsForStorage.privateKeyData,
        passphrase: secretsForStorage.passphrase,
        ftpsEnabled: config.ftpsEnabled,
        proxyType: config.proxyType,
        proxyHost: config.proxyHost,
        proxyPort: config.proxyPort,
        proxyUsername: config.proxyUsername,
        proxyPassword: secretsForStorage.proxyPassword,
        compression: config.compression,
        keepAlive: config.keepAlive,
        keepAliveInterval: config.keepAliveInterval,
        serverAliveCountMax: config.serverAliveCountMax,
        domain: config.domain,
        rdpResolution: config.rdpResolution,
        vncColorDepth: config.vncColorDepth,
      });

      // Notify parent to update tab display info (e.g. tab title)
      // May also trigger a connection attempt if there's no open tab
      await onSave?.({
        ...config,
        id: editingConnection.id,
      });

      onOpenChange(false);
      resetConnectionState();
    } catch (error) {
      console.error('[Credential] Failed to save connection credentials:', error);
      toast.error(t('connectionDialog.toast.credentialSaveFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const updateConfig = (updates: Partial<ConnectionConfig>) => {
    setConfig(prev => ({ ...prev, ...updates }));
    setFieldErrors(prev => {
      if (Object.keys(prev).length === 0) return prev;
      const next = { ...prev };
      if ('name' in updates) delete next.name;
      if ('host' in updates) delete next.host;
      if ('username' in updates) delete next.username;
      if ('password' in updates) delete next.password;
      if ('privateKeyPath' in updates || 'privateKeyData' in updates) delete next.privateKey;
      if ('authMethod' in updates || 'protocol' in updates) {
        delete next.username;
        delete next.password;
        delete next.privateKey;
      }
      return next;
    });
  };

  const handleOpenChange = (newOpen: boolean) => {
    // If trying to close while connecting, cancel first then close
    if (!newOpen && isConnecting) {
      // Cancel connection and then close
      void handleCancelConnectionAttempt().then(() => {
        resetConnectionState();
        onOpenChange(false);
      });
      return;
    }
    onOpenChange(newOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="!inset-0 !m-auto w-[900px] h-[680px] max-w-[90vw] max-h-[90vh] flex flex-col p-0 gap-0">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-border">
          <DialogTitle className="flex items-center gap-2">
            <div className="p-2 bg-primary/10 rounded-lg">
              <Server className="h-5 w-5 text-primary" />
            </div>
            <div>
              <div>{editingConnection ? t('connectionDialog.title.edit') : t('connectionDialog.title.new')}</div>
              <DialogDescription className="mt-1">
                {t('connectionDialog.description')}
              </DialogDescription>
            </div>
          </DialogTitle>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as ConnectionDialogTab)}
          className="flex-1 flex flex-col overflow-hidden"
        >
          <TabsList className="w-full justify-start rounded-none border-b border-border bg-transparent h-auto p-0 px-4 overflow-x-auto">
            <TabsTrigger
              value="connection"
              className="flex items-center gap-1 rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2.5 py-2.5 text-sm whitespace-nowrap"
            >
              <Server className="h-3.5 w-3.5" />
              <span>{t('connectionDialog.tab.connection')}</span>
              {connectionErrorCount > 0 && (
                <span className="ml-1 inline-flex items-center">
                  <span aria-hidden="true" className="h-2 w-2 rounded-full bg-destructive" />
                  <span className="sr-only">
                    {t('connectionDialog.error.tabErrorCount', { count: connectionErrorCount })}
                  </span>
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="authentication"
              className="flex items-center gap-1 rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2.5 py-2.5 text-sm whitespace-nowrap"
            >
              <Shield className="h-3.5 w-3.5" />
              <span>{t('connectionDialog.tab.auth')}</span>
              {authErrorCount > 0 && (
                <span className="ml-1 inline-flex items-center">
                  <span aria-hidden="true" className="h-2 w-2 rounded-full bg-destructive" />
                  <span className="sr-only">
                    {t('connectionDialog.error.tabErrorCount', { count: authErrorCount })}
                  </span>
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="proxy"
              className="flex items-center gap-1 rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2.5 py-2.5 text-sm whitespace-nowrap"
            >
              <Network className="h-3.5 w-3.5" />
              <span>{t('connectionDialog.tab.proxy')}</span>
            </TabsTrigger>
            <TabsTrigger
              value="advanced"
              className="flex items-center gap-1 rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2.5 py-2.5 text-sm whitespace-nowrap"
            >
              <TerminalIcon className="h-3.5 w-3.5" />
              <span>{t('connectionDialog.tab.advanced')}</span>
            </TabsTrigger>
          </TabsList>

          {totalErrorCount > 0 && (
            <div
              role="alert"
              className="mx-6 mt-3 flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('connectionDialog.error.summary', { count: totalErrorCount })}</span>
            </div>
          )}

          <TabsContent value="connection" className="flex-1 overflow-y-auto px-6 py-4 space-y-4 mt-0">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Server className="h-4 w-4" />
                  {t('connectionDialog.section.basicSettings')}
                </CardTitle>
                <CardDescription>
                  {t('connectionDialog.section.basicSettingsDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <FormField label={t('connectionDialog.label.connectionName')} error={fieldErrors.name} required>
                    {(controlProps) => (
                      <Input
                        ref={registerFieldRef('name')}
                        {...controlProps}
                        placeholder={t('connectionDialog.placeholder.connectionName')}
                        value={config.name}
                        onChange={(e) => updateConfig({ name: e.target.value })}
                      />
                    )}
                  </FormField>
                  <FormField label={t('connectionDialog.label.protocol')}>
                    {(controlProps) => (
                      <Select
                        value={config.protocol}
                        onValueChange={(value: ConnectionConfig['protocol']) => {
                          const validAuthMethods = getAuthMethods(value);
                          const currentAuthValid = validAuthMethods.includes(config.authMethod);
                          const defaultPort = getDefaultPort(value);
                          updateConfig({
                            protocol: value,
                            port: defaultPort,
                            ...(!currentAuthValid && { authMethod: validAuthMethods[0] }),
                            ...(value !== 'FTP' && { ftpsEnabled: undefined }),
                          });
                          setDisplayValues(prev => ({ ...prev, port: defaultPort }));
                        }}
                      >
                        <SelectTrigger {...controlProps}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="SSH">SSH</SelectItem>
                          <SelectItem value="SFTP">SFTP</SelectItem>
                          <SelectItem value="FTP">FTP</SelectItem>
                          {/* Unimplemented protocols hidden until backends land.
                              RDP/VNC/Telnet/Raw/Serial were previously selectable but
                              either returned "not implemented" or incorrectly used SSH. */}
                        </SelectContent>
                      </Select>
                    )}
                  </FormField>
                </div>

                <div className="grid grid-cols-3 gap-4">
                  <FormField
                    className="col-span-2"
                    label={t('connectionDialog.label.host')}
                    error={fieldErrors.host}
                    required
                  >
                    {(controlProps) => (
                      <Input
                        ref={registerFieldRef('host')}
                        {...controlProps}
                        placeholder={t('connectionDialog.placeholder.host')}
                        value={config.host}
                        onChange={(e) => updateConfig({ host: e.target.value })}
                      />
                    )}
                  </FormField>
                  <FormField label={t('connectionDialog.label.port')}>
                    {(controlProps) => (
                      <Input
                        {...controlProps}
                        type="number"
                        value={displayValues.port}
                        onChange={(e) => handleNumberInput('port', e.target.value, (n) => updateConfig({ port: n }))}
                      />
                    )}
                  </FormField>
                </div>

                {/* Username — hidden for VNC (VNC uses password-only auth) */}
                {config.protocol !== 'VNC' && (
                  <FormField
                    label={t('connectionDialog.label.username')}
                    error={fieldErrors.username}
                    required={requiresUsername}
                  >
                    {(controlProps) => (
                      <Input
                        ref={registerFieldRef('username')}
                        {...controlProps}
                        placeholder={t('connectionDialog.placeholder.username')}
                        value={config.username}
                        onChange={(e) => updateConfig({ username: e.target.value })}
                      />
                    )}
                  </FormField>
                )}

                {/* RDP-specific: domain and resolution */}
                {config.protocol === 'RDP' && (
                  <div className="grid grid-cols-2 gap-4">
                    <FormField label={t('connectionDialog.label.domain')}>
                      {(controlProps) => (
                        <Input
                          {...controlProps}
                          placeholder={t('connectionDialog.placeholder.domain')}
                          value={config.domain || ''}
                          onChange={(e) => updateConfig({ domain: e.target.value })}
                        />
                      )}
                    </FormField>
                    <FormField label={t('connectionDialog.label.displayResolution')}>
                      {(controlProps) => (
                        <Select
                          value={config.rdpResolution || 'fit'}
                          onValueChange={(value) => updateConfig({ rdpResolution: value as ConnectionConfig['rdpResolution'] })}
                        >
                          <SelectTrigger {...controlProps}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="fit">{t('connectionDialog.rdp.fitToWindow')}</SelectItem>
                            <SelectItem value="1024x768">{t('connectionDialog.rdp.h1024x768')}</SelectItem>
                            <SelectItem value="1280x720">{t('connectionDialog.rdp.h1280x720')}</SelectItem>
                            <SelectItem value="1920x1080">{t('connectionDialog.rdp.h1920x1080')}</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    </FormField>
                  </div>
                )}

                {/* VNC-specific: color depth */}
                {config.protocol === 'VNC' && (
                  <FormField label={t('connectionDialog.label.colorDepth')}>
                    {(controlProps) => (
                      <Select
                        value={config.vncColorDepth || '24'}
                        onValueChange={(value) => updateConfig({ vncColorDepth: value as ConnectionConfig['vncColorDepth'] })}
                      >
                        <SelectTrigger {...controlProps}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="24">{t('connectionDialog.vnc.trueColor')}</SelectItem>
                          <SelectItem value="16">{t('connectionDialog.vnc.highColor')}</SelectItem>
                          <SelectItem value="8">{t('connectionDialog.vnc.colors256')}</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </FormField>
                )}

                {/* Desktop protocol info */}
                {isDesktopProtocol(config.protocol) && (
                  <div className="p-4 bg-muted rounded-lg">
                    <div className="flex items-center gap-2 mb-2">
                      <Monitor className="h-4 w-4" />
                      <span className="font-medium">{t('connectionDialog.desktopInfo.title')}</span>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {config.protocol === 'RDP'
                        ? t('connectionDialog.desktopInfo.rdp')
                        : t('connectionDialog.desktopInfo.vnc')}
                    </p>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="authentication" className="flex-1 overflow-y-auto px-6 py-4 space-y-4 mt-0">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Shield className="h-4 w-4" />
                  {t('connectionDialog.section.authentication')}
                </CardTitle>
                <CardDescription>
                  {t('connectionDialog.section.authenticationDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <FormField label={t('connectionDialog.section.authentication')}>
                  {(controlProps) => (
                    <Select
                      value={config.authMethod}
                      onValueChange={(value: ConnectionConfig['authMethod']) => updateConfig({ authMethod: value })}
                    >
                      <SelectTrigger {...controlProps}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {getAuthMethods(config.protocol).map((method) => (
                          <SelectItem key={method} value={method}>
                            {method === 'password' ? t('connectionDialog.authMethod.password') :
                             method === 'publickey' ? t('connectionDialog.authMethod.publicKey') :
                             method === 'keyboard-interactive' ? t('connectionDialog.authMethod.keyboardInteractive') :
                             method === 'anonymous' ? t('connectionDialog.authMethod.anonymous') : method}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </FormField>

                {config.authMethod === 'password' && (
                  <FormField label={t('connectionDialog.label.password')} error={fieldErrors.password} required>
                    {(controlProps) => (
                      <PasswordInput
                        ref={registerFieldRef('password')}
                        {...controlProps}
                        placeholder={t('connectionDialog.placeholder.password')}
                        value={config.password}
                        onChange={(e) => updateConfig({ password: e.target.value })}
                      />
                    )}
                  </FormField>
                )}

                {config.authMethod === 'publickey' && (
                  <div className="space-y-4">
                    <fieldset className="min-w-0 space-y-4">
                      <legend className="sr-only">{t('connectionDialog.label.privateKeyAlternatives')}</legend>
                      <FormField
                        label={t('connectionDialog.label.privateKey')}
                        error={fieldErrors.privateKey}
                        errorId={privateKeyErrorId}
                      >
                        {(controlProps) => (
                          <Input
                            ref={registerFieldRef('privateKey')}
                            {...controlProps}
                            placeholder={t('connectionDialog.placeholder.privateKey')}
                            value={config.privateKeyPath}
                            onChange={(e) => updateConfig({ privateKeyPath: e.target.value })}
                          />
                        )}
                      </FormField>
                      <FormField label={t('connectionDialog.label.privateKeyData')}>
                        {(controlProps) => (
                          <textarea
                            {...controlProps}
                            aria-invalid={fieldErrors.privateKey ? true : undefined}
                            aria-describedby={fieldErrors.privateKey ? privateKeyErrorId : undefined}
                            className="flex min-h-[88px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-xs font-mono shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-invalid:border-destructive"
                            placeholder={t('connectionDialog.placeholder.privateKeyData')}
                            value={config.privateKeyData || ''}
                            onChange={(e) => updateConfig({ privateKeyData: e.target.value })}
                            spellCheck={false}
                            autoComplete="off"
                          />
                        )}
                      </FormField>
                    </fieldset>
                    <FormField label={t('connectionDialog.label.passphrase')}>
                      {(controlProps) => (
                        <PasswordInput
                          {...controlProps}
                          placeholder={t('connectionDialog.placeholder.passphrase')}
                          value={config.passphrase}
                          onChange={(e) => updateConfig({ passphrase: e.target.value })}
                        />
                      )}
                    </FormField>
                  </div>
                )}

                {(config.protocol === 'SSH' || config.protocol === 'Telnet' || config.protocol === 'Raw') && (
                  <FormField
                    label={t('connectionDialog.label.startupCommand')}
                    description={t('connectionDialog.startupCommandDesc')}
                    descriptionClassName="text-xs"
                  >
                    {(controlProps) => (
                      <Input
                        {...controlProps}
                        placeholder={t('connectionDialog.placeholder.startupCommand')}
                        value={config.startupCommand || ''}
                        onChange={(e) => updateConfig({ startupCommand: e.target.value })}
                      />
                    )}
                  </FormField>
                )}

                {config.authMethod === 'anonymous' && (
                  <div className="p-4 bg-muted rounded-lg">
                    <p className="text-sm text-muted-foreground">
                      {t('connectionDialog.securityNote.anonymous')}
                    </p>
                  </div>
                )}

                {config.protocol === 'FTP' && (
                  <>
                    <Separator />
                    <FormField
                      orientation="horizontal"
                      label={t('connectionDialog.ftp.enableFtps')}
                      description={t('connectionDialog.ftp.enableFtpsDesc')}
                    >
                      {(controlProps) => (
                        <Switch
                          {...controlProps}
                          checked={config.ftpsEnabled ?? false}
                          onCheckedChange={(checked) => updateConfig({ ftpsEnabled: checked })}
                        />
                      )}
                    </FormField>
                  </>
                )}

                <div className="p-4 bg-muted rounded-lg">
                  <div className="flex items-center gap-2 mb-2">
                    <Key className="h-4 w-4" />
                    <span className="font-medium">{t('connectionDialog.securityNote.title')}</span>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {config.authMethod === 'password' ? (
                      <>{t('connectionDialog.securityNote.password')}</>
                    ) : config.authMethod === 'anonymous' ? (
                      <>{t('connectionDialog.securityNote.anonymous')}</>
                    ) : (
                      <>{t('connectionDialog.securityNote.publicKey')}</>
                    )}
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="proxy" className="flex-1 overflow-y-auto px-6 py-4 space-y-4 mt-0">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Network className="h-4 w-4" />
                  {t('connectionDialog.section.proxySettings')}
                </CardTitle>
                <CardDescription>
                  {t('connectionDialog.section.proxySettingsDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <FormField label={t('connectionDialog.label.proxyType')}>
                  {(controlProps) => (
                    <Select
                      value={config.proxyType}
                      onValueChange={(value: string) => updateConfig({ proxyType: value as ConnectionConfig['proxyType'] })}
                    >
                      <SelectTrigger {...controlProps}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">{t('connectionDialog.proxy.noProxy')}</SelectItem>
                        <SelectItem value="http">{t('connectionDialog.proxy.httpProxy')}</SelectItem>
                        <SelectItem value="socks4">{t('connectionDialog.proxy.socks4')}</SelectItem>
                        <SelectItem value="socks5">{t('connectionDialog.proxy.socks5')}</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </FormField>

                {config.proxyType !== 'none' && (
                  <>
                    <div className="grid grid-cols-3 gap-4">
                      <FormField className="col-span-2" label={t('connectionDialog.label.proxyHost')}>
                        {(controlProps) => (
                          <Input
                            {...controlProps}
                            placeholder={t('connectionDialog.placeholder.proxyHost')}
                            value={config.proxyHost}
                            onChange={(e) => updateConfig({ proxyHost: e.target.value })}
                          />
                        )}
                      </FormField>
                      <FormField label={t('connectionDialog.label.proxyPort')}>
                        {(controlProps) => (
                          <Input
                            {...controlProps}
                            type="number"
                            value={displayValues.proxyPort}
                            onChange={(e) => handleNumberInput('proxyPort', e.target.value, (n) => updateConfig({ proxyPort: n }))}
                          />
                        )}
                      </FormField>
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <FormField label={t('connectionDialog.label.proxyUsername')}>
                        {(controlProps) => (
                          <Input
                            {...controlProps}
                            placeholder={t('connectionDialog.placeholder.proxyUsername')}
                            value={config.proxyUsername}
                            onChange={(e) => updateConfig({ proxyUsername: e.target.value })}
                          />
                        )}
                      </FormField>
                      <FormField label={t('connectionDialog.label.proxyPassword')}>
                        {(controlProps) => (
                          <PasswordInput
                            {...controlProps}
                            placeholder={t('connectionDialog.placeholder.proxyPassword')}
                            value={config.proxyPassword}
                            onChange={(e) => updateConfig({ proxyPassword: e.target.value })}
                          />
                        )}
                      </FormField>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="advanced" className="flex-1 overflow-y-auto px-6 py-4 space-y-4 mt-0">
            {(() => {
              const hiddenFields = getHiddenFields(config.protocol);
              const isCompHidden = hiddenFields.includes('compression');
              const isKaHidden = hiddenFields.includes('keepAliveInterval');
              const isAllHidden = isCompHidden && isKaHidden;

              if (isAllHidden) {
                return (
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <TerminalIcon className="h-4 w-4" />
                        {t('connectionDialog.section.advancedOptions')}
                      </CardTitle>
                      <CardDescription>
                        {t('connectionDialog.section.noAdvancedOptions', { protocol: config.protocol })}
                      </CardDescription>
                    </CardHeader>
                  </Card>
                );
              }

              return (
                <Card>
                  <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <TerminalIcon className="h-4 w-4" />
                        {t('connectionDialog.section.advancedSsh')}
                      </CardTitle>
                      <CardDescription>
                        {t('connectionDialog.section.advancedSshDesc')}
                      </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-4">
                      {!isCompHidden && (
                        <FormField
                          orientation="horizontal"
                          label={t('connectionDialog.advanced.enableCompression')}
                          description={t('connectionDialog.advanced.enableCompressionDesc')}
                        >
                          {(controlProps) => (
                            <Switch
                              {...controlProps}
                              checked={config.compression}
                              onCheckedChange={(checked) => updateConfig({ compression: checked })}
                            />
                          )}
                        </FormField>
                      )}

                      {!isCompHidden && !isKaHidden && <Separator />}

                      {!isKaHidden && (
                        <>
                          <FormField
                            orientation="horizontal"
                            label={t('connectionDialog.advanced.keepAlive')}
                            description={t('connectionDialog.advanced.keepAliveDesc')}
                          >
                            {(controlProps) => (
                              <Switch
                                {...controlProps}
                                checked={config.keepAlive}
                                onCheckedChange={(checked) => updateConfig({ keepAlive: checked })}
                              />
                            )}
                          </FormField>

                          {config.keepAlive && (
                            <div className="grid grid-cols-2 gap-4 ml-4">
                              <FormField label={t('connectionDialog.label.keepAliveInterval')}>
                                {(controlProps) => (
                                  <Input
                                    {...controlProps}
                                    type="number"
                                    value={displayValues.keepAliveInterval}
                                    onChange={(e) => handleNumberInput('keepAliveInterval', e.target.value, (n) => updateConfig({ keepAliveInterval: n }))}
                                  />
                                )}
                              </FormField>
                              <FormField label={t('connectionDialog.label.maxCount')}>
                                {(controlProps) => (
                                  <Input
                                    {...controlProps}
                                    type="number"
                                    value={displayValues.serverAliveCountMax}
                                    onChange={(e) => handleNumberInput('serverAliveCountMax', e.target.value, (n) => updateConfig({ serverAliveCountMax: n }))}
                                  />
                                )}
                              </FormField>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })()}
          </TabsContent>


        </Tabs>

        <DialogFooter className="px-6 py-4 border-t border-border bg-muted/30 flex-col sm:flex-col">
          <div className="flex flex-col gap-3 w-full">
            {/* Save as Connection Option - Only show for new connections */}
            {!editingConnection && (
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Switch
                    id="save-connection"
                    checked={saveAsConnection}
                    onCheckedChange={setSaveAsConnection}
                  />
                  <Label htmlFor="save-connection" className="text-sm cursor-pointer">
                    {t('connectionDialog.saveAsConnection')}
                  </Label>
                </div>
                {saveAsConnection && (
                  <Select value={connectionFolder} onValueChange={setConnectionFolder}>
                    <SelectTrigger aria-label={t('connectionDialog.selectFolder')} className="w-[200px] h-8">
                      <SelectValue placeholder={t('connectionDialog.selectFolder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {availableFolders.length > 0 ? (
                        availableFolders.map((folder) => (
                          <SelectItem key={folder} value={folder}>
                            {folder}
                          </SelectItem>
                        ))
                      ) : (
                        <SelectItem value="All Connections">{t('connectionDialog.allConnections')}</SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                )}
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex justify-end gap-2">
              <Button
                variant={isConnecting ? "destructive" : "outline"}
                onClick={handleCancelConnectionAttempt}
                disabled={isCancelling}
              >
                {isConnecting ? (isCancelling ? t('connectionDialog.button.cancelling') : t('connectionDialog.button.stop')) : t('connectionDialog.button.cancel')}
              </Button>
              {editingConnection ? (
                <Button onClick={() => { void handleSave(); }} className="min-w-[140px]">
                  {t('connectionDialog.button.save')}
                </Button>
              ) : (
                <Button onClick={handleConnect} disabled={isConnecting || isCancelling} className="min-w-[140px]">
                  {isConnecting ? t('connectionDialog.button.connecting') : t('connectionDialog.button.connect')}
                </Button>
              )}
            </div>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
