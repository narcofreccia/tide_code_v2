import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NotificationsSection } from "./NotificationsSection.tsx";
import { resetNotifications, useNotifications } from "../../state/notifications.ts";
import { attachFakeStore, makeThread, mockRpc, modelWith, resetUi } from "../../testHarness.ts";
import type { Project } from "@tide/contracts";

let permission = "default";

beforeEach(() => {
  permission = "default";
  class FakeNotification {
    static get permission() {
      return permission;
    }
    static requestPermission = vi.fn(async () => {
      permission = permission === "denied" ? "denied" : "granted";
      return permission;
    });
  }
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetNotifications();
  resetUi();
});

describe("Notifications settings", () => {
  it("requests permission and enables", async () => {
    render(<NotificationsSection />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("switch", { name: /Notify me/ }));
    await act(async () => undefined);
    expect(useNotifications.getState().enabled).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: /sound/ }));
    expect(useNotifications.getState().sound).toBe(true);
  });

  it("shows help when denied", async () => {
    permission = "denied";
    render(<NotificationsSection />);
    await act(async () => undefined);
    expect(screen.getByRole("status").textContent).toMatch(/blocked/);
    expect((screen.getByRole("switch", { name: /Notify me/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("mutes a project", async () => {
    const project = { id: "p1", title: "Alpha" } as Project;
    attachFakeStore(modelWith({ projects: { p1: project }, threads: { t: makeThread("t") } }));
    render(<NotificationsSection />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("switch", { name: "Alpha" }));
    expect(useNotifications.getState().mutedProjectIds).toEqual(["p1"]);
  });

  it("explains when Web Push is unsupported", async () => {
    render(<NotificationsSection />);
    await act(async () => undefined);
    expect(screen.getByText("Mobile & background push")).toBeDefined();
    expect(screen.getByText(/Service Worker and Push API/)).toBeDefined();
  });

  describe("with Web Push", () => {
    let subscription: { endpoint: string; toJSON: () => unknown; unsubscribe: ReturnType<typeof vi.fn> } | null;
    beforeEach(() => {
      subscription = null;
      const created = {
        endpoint: "https://push.example/1",
        toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }),
        unsubscribe: vi.fn(async () => true),
      };
      const pushManager = {
        getSubscription: vi.fn(async () => subscription),
        subscribe: vi.fn(async () => {
          subscription = created;
          return created;
        }),
      };
      const registration = { pushManager };
      vi.stubGlobal("PushManager", class {});
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: { getRegistration: vi.fn(async () => registration), register: vi.fn(async () => registration) },
      });
      permission = "granted";
    });
    afterEach(() => {
      Reflect.deleteProperty(navigator, "serviceWorker");
    });

    it("enables, tests and disables push", async () => {
      const rpc = mockRpc({
        "push.vapidKey": () => ({ publicKey: "AQAB", enabled: true, subscriptions: 0 }),
        "push.subscribe": () => ({ ok: true, count: 1 }),
        "push.unsubscribe": () => ({ ok: true, count: 0 }),
        "push.test": () => ({ sent: 1, failed: 0 }),
      });
      render(<NotificationsSection />);
      await act(async () => undefined);
      expect(screen.queryByRole("button", { name: "Send test push" })).toBeNull();

      fireEvent.click(screen.getByRole("switch", { name: /Push notifications on this device/ }));
      await act(async () => undefined);
      expect(rpc).toHaveBeenCalledWith("push.subscribe", expect.objectContaining({ subscription: expect.objectContaining({ endpoint: "https://push.example/1" }) }));

      fireEvent.click(screen.getByRole("button", { name: "Send test push" }));
      await act(async () => undefined);
      expect(screen.getByText("Sent to 1 device(s)")).toBeDefined();

      fireEvent.click(screen.getByRole("switch", { name: /Push notifications on this device/ }));
      await act(async () => undefined);
      expect(rpc).toHaveBeenCalledWith("push.unsubscribe", { endpoint: "https://push.example/1" });
      expect(screen.queryByRole("button", { name: "Send test push" })).toBeNull();
    });
  });
});
