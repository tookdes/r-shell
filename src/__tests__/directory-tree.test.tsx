import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DirectoryTree } from "../components/directory-tree";

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

function makeLoader(
  map: Record<string, string[]>,
): (path: string) => Promise<string[]> {
  return (path: string) => Promise.resolve(map[path] ?? []);
}

describe("DirectoryTree", () => {
  const defaultLoader = makeLoader({
    "/": ["home", "tmp"],
    "/home": ["user"],
    "/tmp": [],
  });

  it("lazy-loads and caches directory children on expand", async () => {
    const loader = vi.fn().mockImplementation(defaultLoader);

    render(
      <DirectoryTree
        loadDirectory={loader}
        currentPath="/"
        onNavigate={() => {}}
      />,
    );

    await waitFor(() => expect(loader).toHaveBeenCalledWith("/"));

    await screen.findByTitle("Expand home");
    fireEvent.click(screen.getByTitle("Expand home"));

    await waitFor(() => {
      const homeCalls = loader.mock.calls.filter((c) => c[0] === "/home");
      expect(homeCalls).toHaveLength(1);
    });

    // Second expand should NOT re-fetch (cache hit)
    fireEvent.click(screen.getByTitle("Collapse home"));
    fireEvent.click(screen.getByTitle("Expand home"));

    const homeCalls = loader.mock.calls.filter((c) => c[0] === "/home");
    expect(homeCalls).toHaveLength(1);
  });

  it("clicking a row triggers navigation", async () => {
    const onNavigate = vi.fn();

    render(
      <DirectoryTree
        loadDirectory={defaultLoader}
        currentPath="/"
        onNavigate={onNavigate}
      />,
    );

    await screen.findByRole("treeitem", { name: "home" });

    fireEvent.click(screen.getByTitle("Navigate to /home"));
    expect(onNavigate).toHaveBeenCalledWith("/home");
  });

  it("supports keyboard navigation, roving tabindex, and enter-to-navigate", async () => {
    const onNavigate = vi.fn();

    render(
      <DirectoryTree
        loadDirectory={defaultLoader}
        currentPath="/"
        onNavigate={onNavigate}
      />,
    );

    await screen.findByRole("treeitem", { name: "home" });

    const tree = screen.getByRole("tree", { name: "Directories" });
    expect(tree.hasAttribute("tabindex")).toBe(false);

    const items = screen.getAllByRole("treeitem");
    expect(items).toHaveLength(3);
    expect(items[0].tabIndex).toBe(0);
    expect(items[1].tabIndex).toBe(-1);
    expect(items[2].tabIndex).toBe(-1);

    // No aria-hidden, mouse-focusable buttons inside a roving tree item.
    expect(tree.querySelector("button, [aria-hidden=true][tabindex]")).toBeNull();

    items[0].focus();
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    expect(items[0].tabIndex).toBe(-1);
    expect(items[1].tabIndex).toBe(0);

    fireEvent.keyDown(items[1], { key: "Enter" });
    expect(onNavigate).toHaveBeenCalledWith("/home");
  });

  it("keeps pointer and arrow operations on the actual tree item", async () => {
    const onNavigate = vi.fn();
    const view = render(<DirectoryTree loadDirectory={defaultLoader} currentPath="/" onNavigate={onNavigate} />);
    const root = await screen.findByRole("treeitem", { name: "/" });
    const home = await screen.findByRole("treeitem", { name: "home" });
    fireEvent.click(screen.getByTitle("Expand home").querySelector("svg")!);
    const user = await screen.findByRole("treeitem", { name: "user" });
    expect(document.activeElement).toBe(home);
    expect(home.tabIndex).toBe(0);
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(home, { key: "ArrowRight" });
    expect(document.activeElement).toBe(user);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(user.getAttribute("aria-level")).toBe("3");
    expect(home.getAttribute("aria-setsize")).toBe("2");
    expect(home.getAttribute("aria-posinset")).toBe("1");
    view.rerender(<DirectoryTree loadDirectory={defaultLoader} currentPath="/tmp" onNavigate={onNavigate} />);
    expect(user.tabIndex).toBe(0);
    fireEvent.keyDown(user, { key: "Enter" });
    expect(onNavigate.mock.calls).toEqual([["/home/user"]]);
    fireEvent.keyDown(user, { key: "Home" });
    expect(document.activeElement).toBe(root);
    fireEvent.keyDown(root, { key: "ArrowLeft" });
    expect(root.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("treeitem", { name: "home" })).toBeNull();
  });

  it("never activates a disabled directory by keyboard or pointer", () => {
    const onNavigate = vi.fn();
    const loader = vi.fn().mockResolvedValue([]);
    render(<DirectoryTree disabled currentPath="/" loadDirectory={loader} onNavigate={onNavigate} />);
    const root = screen.getByRole("treeitem", { name: "/" });
    fireEvent.keyDown(root, { key: "Enter" });
    fireEvent.keyDown(root, { key: "ArrowLeft" });
    fireEvent.click(screen.getByTestId("tree-row-/"));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
    expect(root.getAttribute("aria-disabled")).toBe("true");
    expect(root.getAttribute("aria-expanded")).toBe("true");
  });

  beforeEach(() => vi.clearAllMocks());
});
