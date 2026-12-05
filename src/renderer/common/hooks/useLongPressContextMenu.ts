import {
    useCallback,
    useEffect,
    useRef,
    type MouseEvent as ReactMouseEvent,
    type TouchEvent as ReactTouchEvent,
} from 'react';

const LONG_PRESS_DELAY_MS = 480;
const MOVE_TOLERANCE_PX = 10;
const CLICK_SUPPRESS_GRACE_MS = 400;
const UNRELEASED_SUPPRESS_TTL_MS = 5000;

export interface LongPressOptions {
    /** 禁用长按触发（例如不需要弹出菜单的项） */
    disabled?: boolean;
    /** 忽略内部交互子元素（如按钮、链接）上的长按，默认 false */
    ignoreInteractiveChildren?: boolean;
}

export interface LongPressTouchHandlers<T extends HTMLElement = HTMLElement> {
    onTouchStart: (e: ReactTouchEvent<T>) => void;
    onTouchMove: (e: ReactTouchEvent<T>) => void;
    onTouchEnd: (e: ReactTouchEvent<T>) => void;
    onTouchCancel: (e: ReactTouchEvent<T>) => void;
}

let cleanupActiveSuppression: (() => void) | null = null;

/**
 * 长按触发菜单后，拦截本次手势后续产生的原生 contextmenu 与合成 click，
 * 避免安卓 WebView 弹出系统选择菜单，或抬手时误触底部元素 / 刚打开的菜单项。
 */
function armTouchMenuSuppression(): void {
    cleanupActiveSuppression?.();

    let released = false;
    let graceTimer: number | null = null;
    let safetyTimer: number | null = null;

    const cleanup = () => {
        if (graceTimer != null) {
            window.clearTimeout(graceTimer);
            graceTimer = null;
        }
        if (safetyTimer != null) {
            window.clearTimeout(safetyTimer);
            safetyTimer = null;
        }
        document.removeEventListener('contextmenu', onContextMenuCapture, true);
        document.removeEventListener('click', onClickCapture, true);
        document.removeEventListener('touchend', onTouchEndCapture, true);
        document.removeEventListener('touchcancel', onTouchEndCapture, true);
        document.removeEventListener('touchstart', onNewTouchCapture, true);
        document.removeEventListener('pointerdown', onNewPointerCapture, true);
        if (cleanupActiveSuppression === cleanup) {
            cleanupActiveSuppression = null;
        }
    };

    const onContextMenuCapture = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
    };

    const onClickCapture = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        if (released) {
            cleanup();
        }
    };

    const onTouchEndCapture = (event: TouchEvent) => {
        if (released) return;
        if (event.cancelable) {
            event.preventDefault();
        }
        released = true;
        if (graceTimer != null) window.clearTimeout(graceTimer);
        graceTimer = window.setTimeout(cleanup, CLICK_SUPPRESS_GRACE_MS);
    };

    const onNewTouchCapture = () => {
        if (released) {
            cleanup();
        }
    };

    const onNewPointerCapture = (event: PointerEvent) => {
        if (released || event.pointerType === 'mouse') {
            cleanup();
        }
    };

    cleanupActiveSuppression = cleanup;
    safetyTimer = window.setTimeout(cleanup, UNRELEASED_SUPPRESS_TTL_MS);

    document.addEventListener('contextmenu', onContextMenuCapture, true);
    document.addEventListener('click', onClickCapture, true);
    document.addEventListener('touchend', onTouchEndCapture, { capture: true, passive: false });
    document.addEventListener('touchcancel', onTouchEndCapture, true);
    document.addEventListener('touchstart', onNewTouchCapture, true);
    document.addEventListener('pointerdown', onNewPointerCapture, true);
}

function isInsideInteractiveChild(target: EventTarget | null, currentTarget: HTMLElement): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target === currentTarget) return false;
    const interactive = target.closest('button, a, input, select, textarea');
    return interactive != null && interactive !== currentTarget;
}

function createSyntheticContextEvent<T extends HTMLElement>(
    clientX: number,
    clientY: number,
    currentTarget: T,
    target: EventTarget,
): ReactMouseEvent<T> {
    return {
        type: 'contextmenu',
        button: 2,
        buttons: 2,
        clientX,
        clientY,
        currentTarget,
        target,
        preventDefault() {},
        stopPropagation() {},
    } as unknown as ReactMouseEvent<T>;
}

export interface LongPressController {
    start: <T extends HTMLElement>(
        e: ReactTouchEvent<T>,
        onTrigger: (syntheticEvent: ReactMouseEvent<T>) => void,
        options?: LongPressOptions,
    ) => void;
    move: <T extends HTMLElement>(e: ReactTouchEvent<T>) => void;
    cancel: () => void;
}

/**
 * 命令式长按控制器：适合虚拟列表等无需为每行分配独立 Hook 状态的场景。
 */
export function createLongPressController(): LongPressController {
    let timerId: number | null = null;
    let originX = 0;
    let originY = 0;
    let removeScrollListener: (() => void) | null = null;

    const cancel = () => {
        if (timerId != null) {
            window.clearTimeout(timerId);
            timerId = null;
        }
        if (removeScrollListener) {
            removeScrollListener();
            removeScrollListener = null;
        }
    };

    const start = <T extends HTMLElement>(
        e: ReactTouchEvent<T>,
        onTrigger: (syntheticEvent: ReactMouseEvent<T>) => void,
        options?: LongPressOptions,
    ) => {
        cancel();
        if (options?.disabled) return;
        if (e.touches.length !== 1) return;

        const currentTarget = e.currentTarget;
        const target = e.target;
        if (options?.ignoreInteractiveChildren && isInsideInteractiveChild(target, currentTarget)) {
            return;
        }

        const touch = e.touches[0];
        originX = touch.clientX;
        originY = touch.clientY;

        const onScroll = () => cancel();
        window.addEventListener('scroll', onScroll, { capture: true, passive: true });
        removeScrollListener = () => window.removeEventListener('scroll', onScroll, true);

        timerId = window.setTimeout(() => {
            cancel();
            armTouchMenuSuppression();
            onTrigger(createSyntheticContextEvent(originX, originY, currentTarget, target));
        }, LONG_PRESS_DELAY_MS);
    };

    const move = <T extends HTMLElement>(e: ReactTouchEvent<T>) => {
        if (timerId == null) return;
        if (e.touches.length !== 1) {
            cancel();
            return;
        }
        const touch = e.touches[0];
        const dx = touch.clientX - originX;
        const dy = touch.clientY - originY;
        if (dx * dx + dy * dy > MOVE_TOLERANCE_PX * MOVE_TOLERANCE_PX) {
            cancel();
        }
    };

    return { start, move, cancel };
}

/**
 * 为支持右键菜单的组件提供移动端长按触发能力（桌面端鼠标操作不受影响）。
 */
export function useLongPressContextMenu<T extends HTMLElement = HTMLElement>(
    onContextMenu?: (e: ReactMouseEvent<T>) => void,
    options?: LongPressOptions,
): LongPressTouchHandlers<T> {
    const controllerRef = useRef<LongPressController | null>(null);
    if (!controllerRef.current) {
        controllerRef.current = createLongPressController();
    }

    const callbackRef = useRef(onContextMenu);
    callbackRef.current = onContextMenu;
    const disabled = options?.disabled || !onContextMenu;
    const ignoreInteractiveChildren = options?.ignoreInteractiveChildren ?? false;

    useEffect(() => () => controllerRef.current?.cancel(), []);

    const onTouchStart = useCallback(
        (e: ReactTouchEvent<T>) => {
            if (disabled) return;
            controllerRef.current?.start(e, (synthEvent) => callbackRef.current?.(synthEvent), {
                disabled,
                ignoreInteractiveChildren,
            });
        },
        [disabled, ignoreInteractiveChildren],
    );

    const onTouchMove = useCallback((e: ReactTouchEvent<T>) => {
        controllerRef.current?.move(e);
    }, []);

    const onTouchEnd = useCallback(() => {
        controllerRef.current?.cancel();
    }, []);

    const onTouchCancel = useCallback(() => {
        controllerRef.current?.cancel();
    }, []);

    return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
}
