import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLongPressController } from './useLongPressContextMenu.ts';

function setupDomStubs() {
    const docListeners = new Map<string, Set<(ev: any) => void>>();
    const winListeners = new Map<string, Set<(ev: any) => void>>();

    class FakeElement {
        tagName: string;
        closestSelector: string | null = null;
        constructor(tagName: string, closestSelector: string | null = null) {
            this.tagName = tagName;
            this.closestSelector = closestSelector;
        }
        closest(selector: string) {
            if (!this.closestSelector) return null;
            return selector.includes(this.closestSelector) ? this : null;
        }
    }

    (globalThis as any).HTMLElement = FakeElement;
    (globalThis as any).PointerEvent = class FakePointerEvent {
        pointerType: string;
        constructor(pointerType = 'touch') {
            this.pointerType = pointerType;
        }
    };
    (globalThis as any).document = {
        addEventListener(type: string, fn: (ev: any) => void) {
            if (!docListeners.has(type)) docListeners.set(type, new Set());
            docListeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: (ev: any) => void) {
            docListeners.get(type)?.delete(fn);
        },
    };
    (globalThis as any).window = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        addEventListener(type: string, fn: (ev: any) => void) {
            if (!winListeners.has(type)) winListeners.set(type, new Set());
            winListeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: (ev: any) => void) {
            winListeners.get(type)?.delete(fn);
        },
    };

    const dispatchDoc = (type: string, extra: Record<string, any> = {}) => {
        let prevented = false;
        let stopped = false;
        const ev = {
            cancelable: true,
            preventDefault() {
                prevented = true;
            },
            stopPropagation() {
                stopped = true;
            },
            ...extra,
        };
        for (const fn of [...(docListeners.get(type) ?? [])]) {
            fn(ev);
        }
        return { prevented, stopped };
    };

    return { FakeElement, dispatchDoc };
}

test('triggers context menu after hold and suppresses trailing native contextmenu and click', async () => {
    const { FakeElement, dispatchDoc } = setupDomStubs();
    const controller = createLongPressController();
    const container = new FakeElement('TR');
    let triggered: { x: number; y: number } | null = null;

    controller.start(
        {
            touches: [{ clientX: 120, clientY: 240 }],
            currentTarget: container,
            target: container,
        } as any,
        (ev) => {
            triggered = { x: ev.clientX, y: ev.clientY };
        },
    );

    await new Promise((r) => setTimeout(r, 520));
    assert.deepEqual(triggered, { x: 120, y: 240 });

    const nativeCtx = dispatchDoc('contextmenu');
    assert.equal(nativeCtx.prevented, true);
    assert.equal(nativeCtx.stopped, true);

    const endEv = dispatchDoc('touchend');
    assert.equal(endEv.prevented, true);

    const trailingClick = dispatchDoc('click');
    assert.equal(trailingClick.prevented, true);
    assert.equal(trailingClick.stopped, true);

    // Next fresh tap is not blocked
    dispatchDoc('touchstart');
    const nextClick = dispatchDoc('click');
    assert.equal(nextClick.prevented, false);
});

test('cancels when finger moves beyond tolerance or lifts early', async () => {
    const { FakeElement } = setupDomStubs();
    const controller = createLongPressController();
    const container = new FakeElement('DIV');
    let count = 0;

    controller.start(
        {
            touches: [{ clientX: 100, clientY: 100 }],
            currentTarget: container,
            target: container,
        } as any,
        () => {
            count += 1;
        },
    );
    controller.move({ touches: [{ clientX: 100, clientY: 120 }] } as any);

    await new Promise((r) => setTimeout(r, 520));
    assert.equal(count, 0);

    controller.start(
        {
            touches: [{ clientX: 100, clientY: 100 }],
            currentTarget: container,
            target: container,
        } as any,
        () => {
            count += 1;
        },
    );
    controller.cancel();

    await new Promise((r) => setTimeout(r, 520));
    assert.equal(count, 0);
});

test('skips nested interactive children when ignoreInteractiveChildren is true', async () => {
    const { FakeElement } = setupDomStubs();
    const controller = createLongPressController();
    const row = new FakeElement('TR');
    const nestedBtn = new FakeElement('BUTTON', 'button');
    let count = 0;

    controller.start(
        {
            touches: [{ clientX: 50, clientY: 50 }],
            currentTarget: row,
            target: nestedBtn,
        } as any,
        () => {
            count += 1;
        },
        { ignoreInteractiveChildren: true },
    );

    await new Promise((r) => setTimeout(r, 520));
    assert.equal(count, 0);
});
