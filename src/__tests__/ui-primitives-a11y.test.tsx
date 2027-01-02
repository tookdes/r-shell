import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WelcomeScreen } from "@/components/welcome-screen";
import { SystemMonitor } from "@/components/system-monitor";
import { FilePanel } from "@/components/file-panel";
import { SyncDialog } from "@/components/sync-dialog";
import { IntegratedFileBrowser } from "@/components/integrated-file-browser";
import { LogMonitor } from "@/components/log-monitor";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { FOCUS_VISIBLE_RING_CLASS } from "@/components/ui/utils";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("@/lib/async-retry", () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock("recharts", () => {
  const Stub = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    ResponsiveContainer: Stub,
    LineChart: Stub,
    AreaChart: Stub,
    Line: () => null,
    Area: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
    ReferenceLine: () => null,
  };
});

vi.mock("@/components/directory-tree", () => ({
  DirectoryTree: () => <div data-testid="directory-tree" />,
}));

vi.mock("@/components/transfer-queue", () => ({
  TransferQueue: () => null,
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSeparator: () => <hr />,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("WelcomeScreen quick-action accessibility", () => {
  it("renders quick actions as native buttons with visible focus ring styling", () => {
    const onNewConnection = vi.fn();
    const onOpenSettings = vi.fn();

    render(
      <WelcomeScreen
        onNewConnection={onNewConnection}
        onOpenSettings={onOpenSettings}
      />,
    );

    const getStartedCard = screen.getByText("Get Started").closest('[data-slot="card"]') as HTMLElement;
    const cardScope = within(getStartedCard);

    const newConnBtn = cardScope.getByRole("button", { name: /^New Connection/i });
    const connManagerBtn = cardScope.getByRole("button", { name: /^Connection Manager/i });
    const prefsBtn = cardScope.getByRole("button", { name: /^Preferences/i });

    for (const btn of [newConnBtn, connManagerBtn, prefsBtn]) {
      expect(btn.tagName).toBe("BUTTON");
      expect(btn.getAttribute("type")).toBe("button");
      for (const token of FOCUS_VISIBLE_RING_CLASS.split(" ")) {
        expect(btn.className).toContain(token);
      }
    }

    fireEvent.click(newConnBtn);
    expect(onNewConnection).toHaveBeenCalledTimes(1);

    fireEvent.click(prefsBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe("SystemMonitor sortable process headers accessibility", () => {
  it("exposes native sort buttons and aria-sort on CPU and Memory headers", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_system_stats") {
        return {
          cpu: 25,
          memory: 40,
          memoryTotal: 16384,
          memoryUsed: 6553,
          diskUsage: 50,
          uptime: "1d 2h",
        };
      }
      if (command === "get_processes") {
        return [
          { pid: 101, user: "root", cpu: 15.2, mem: 4.5, command: "node" },
        ];
      }
      if (command === "get_disk_usage") return [];
      if (command === "get_network_interfaces") return [];
      if (command === "get_gpu_info") return [];
      return null;
    });

    render(<SystemMonitor connectionId="conn-1" active />);

    const cpuButton = await screen.findByRole("button", { name: "CPU" });
    const memButton = screen.getByRole("button", { name: "Mem" });

    const cpuHeader = cpuButton.closest("th");
    const memHeader = memButton.closest("th");
    expect(cpuHeader?.getAttribute("aria-sort")).toBe("descending");
    expect(memHeader?.getAttribute("aria-sort")).toBe("none");

    fireEvent.click(memButton);

    await waitFor(() => {
      expect(memHeader?.getAttribute("aria-sort")).toBe("descending");
      expect(cpuHeader?.getAttribute("aria-sort")).toBe("none");
    });
  });
});

describe("Raw text input focus indicators", () => {
  it("FilePanel filter wrapper applies focus-within ring classes", () => {
    render(
      <FilePanel
        mode="local"
        label="Local"
        isActive
        initialPath="/"
        onLoadDirectory={async () => []}
        onActivate={() => {}}
      />,
    );

    const filterInput = screen.getByLabelText("Filter files");
    const wrapper = filterInput.parentElement;
    expect(wrapper?.className).toContain("focus-within:ring-ring/50");
    expect(wrapper?.className).toContain("focus-within:ring-[3px]");
  });

  it("SyncDialog exclude patterns reuses shared Input primitive with focus-visible ring", () => {
    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="/local"
        remotePath="/remote"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={() => {}}
      />,
    );

    const excludeInput = screen.getByLabelText(/Exclude/i);
    expect(excludeInput.getAttribute("data-slot")).toBe("input");
    expect(excludeInput.className).toContain("focus-visible:ring-ring/50");
    expect(excludeInput.className).toContain("focus-visible:ring-[3px]");
  });

  it("IntegratedFileBrowser editable directory path wrapper applies focus-within ring", async () => {
    mocks.invoke.mockResolvedValue([]);

    render(
      <IntegratedFileBrowser
        connectionId="conn-1"
        host="example.com"
        isConnected
      />,
    );

    const editPathBtn = await screen.findByRole("button", { name: "Edit path" });
    fireEvent.click(editPathBtn);

    const pathInput = await screen.findByLabelText("Directory path");
    const wrapper = pathInput.parentElement;
    expect(wrapper?.className).toContain("focus-within:ring-ring/50");
    expect(wrapper?.className).toContain("focus-within:ring-[3px]");
  });
});

describe("ResizableHandle accessibility", () => {
  it("provides default and custom localized aria-labels and FOCUS_VISIBLE_RING_CLASS", () => {
    render(
      <ResizablePanelGroup direction="horizontal">
        <ResizablePanel defaultSize={34} minSize={10}>
          <div>Pane 1</div>
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel defaultSize={33} minSize={10}>
          <div>Pane 2</div>
        </ResizablePanel>
        <ResizableHandle aria-label="Resize custom pane" />
        <ResizablePanel defaultSize={33} minSize={10}>
          <div>Pane 3</div>
        </ResizablePanel>
      </ResizablePanelGroup>,
    );

    const defaultHandle = screen.getByRole("separator", { name: "Resize panels" });
    const customHandle = screen.getByRole("separator", { name: "Resize custom pane" });

    for (const handle of [defaultHandle, customHandle]) {
      for (const token of FOCUS_VISIBLE_RING_CLASS.split(" ")) {
        expect(handle.className).toContain(token);
      }
    }
  });
});

describe("LogMonitor filter controls accessibility", () => {
  it("exposes localized clear button, regex toggle, and aria-pressed level chips", async () => {
    mocks.invoke.mockResolvedValue([]);

    const { container } = render(<LogMonitor connectionId="conn-1" />);
    const scope = within(container);

    const searchInput = scope.getByLabelText("Search logs");
    fireEvent.change(searchInput, { target: { value: "timeout" } });

    const clearButton = scope.getByRole("button", { name: "Clear search" });
    fireEvent.click(clearButton);
    expect((searchInput as HTMLInputElement).value).toBe("");

    const regexToggle = scope.getByRole("button", { name: "Toggle regex search" });
    expect(regexToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(regexToggle);
    expect(regexToggle.getAttribute("aria-pressed")).toBe("true");

    const errorChip = scope.getByRole("button", { name: "E" });
    expect(errorChip.getAttribute("aria-pressed")).toBe("false");
    for (const token of FOCUS_VISIBLE_RING_CLASS.split(" ")) {
      expect(errorChip.className).toContain(token);
    }
    fireEvent.click(errorChip);
    expect(errorChip.getAttribute("aria-pressed")).toBe("true");
  });
});
