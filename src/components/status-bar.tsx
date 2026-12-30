import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from './ui/badge';
import { Separator } from './ui/separator';
import { announce } from '@/lib/live-announcer';

interface StatusBarProps {
  activeConnection?: {
    name: string;
    protocol: string;
    host?: string;
    status: 'connected' | 'connecting' | 'disconnected' | 'pending';
  };
}

export function StatusBar({ activeConnection }: StatusBarProps) {
  const { t } = useTranslation();
  const statusLabel = activeConnection
    ? activeConnection.status === 'connected'
      ? t('statusBar.connected')
      : activeConnection.status === 'connecting'
        ? t('statusBar.connecting')
        : activeConnection.status === 'pending'
          ? t('statusBar.pending')
          : t('statusBar.disconnected')
    : null;

  const prevConnectionRef = useRef<{ name: string; status: string } | undefined>(
    activeConnection
      ? { name: activeConnection.name, status: activeConnection.status }
      : undefined,
  );

  useEffect(() => {
    if (!activeConnection || !statusLabel) {
      prevConnectionRef.current = undefined;
      return;
    }

    const prev = prevConnectionRef.current;
    if (
      prev?.status !== activeConnection.status ||
      prev?.name !== activeConnection.name
    ) {
      announce(`${activeConnection.name}: ${statusLabel}`, 'polite');
    }
    prevConnectionRef.current = {
      name: activeConnection.name,
      status: activeConnection.status,
    };
  }, [activeConnection, statusLabel]);

  return (
    <div className="bg-muted border-t border-border px-4 py-1 flex items-center justify-between text-sm">
      <div className="flex items-center gap-4">
        {activeConnection && statusLabel && (
          <>
            <div
              className="flex items-center gap-2"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <div
                aria-hidden="true"
                title={statusLabel}
                className={`w-2 h-2 rounded-full ${
                  activeConnection.status === 'connected' ? 'bg-green-500' :
                  activeConnection.status === 'connecting' ? 'bg-yellow-500' :
                  activeConnection.status === 'pending' ? 'bg-blue-500 animate-pulse' :
                  'bg-red-500'
                }`}
              />
              <span className={activeConnection.status === 'disconnected' ? 'text-muted-foreground' : ''}>
                {statusLabel}
              </span>
              <span className="text-muted-foreground ml-1">{activeConnection.name}</span>
            </div>

            <Separator orientation="vertical" className="h-4" />

            <Badge variant="outline" className="text-xs">
              {activeConnection.protocol}
            </Badge>

            {activeConnection.host && (
              <>
                <Separator orientation="vertical" className="h-4" />
                <span className="text-muted-foreground">{activeConnection.host}</span>
              </>
            )}
          </>
        )}
      </div>
      
      <div className="flex items-center gap-4">
        <div className="text-muted-foreground" role="status">
          {t('statusBar.ready')}
        </div>
      </div>
    </div>
  );
}