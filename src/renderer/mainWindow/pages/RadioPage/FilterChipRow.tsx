import {
    useCallback,
    useLayoutEffect,
    useRef,
    useState,
    type PointerEvent,
    type ReactNode,
} from 'react';

interface FilterChipRowProps {
    label: string;
    children: ReactNode;
}

interface ChipBar {
    visible: boolean;
    thumb: number;
    offset: number;
}

const HIDDEN_BAR: ChipBar = { visible: false, thumb: 1, offset: 0 };

export default function FilterChipRow({ label, children }: FilterChipRowProps) {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{ pointerId: number; startX: number; startScroll: number } | null>(null);
    const [bar, setBar] = useState<ChipBar>(HIDDEN_BAR);

    const measure = useCallback(() => {
        const el = scrollerRef.current;
        if (!el) return;
        const max = el.scrollWidth - el.clientWidth;
        const visible = max > 1;
        setBar({
            visible,
            thumb: visible ? Math.max(el.clientWidth / el.scrollWidth, 0.18) : 1,
            offset: visible ? el.scrollLeft / max : 0,
        });
    }, []);

    useLayoutEffect(() => {
        measure();
        const scroller = scrollerRef.current;
        const content = contentRef.current;
        if (!scroller) return;
        const observer = new ResizeObserver(measure);
        observer.observe(scroller);
        if (content) observer.observe(content);
        scroller.addEventListener('scroll', measure, { passive: true });
        return () => {
            observer.disconnect();
            scroller.removeEventListener('scroll', measure);
        };
    }, [measure, children]);

    const scrollFromRail = (rail: HTMLDivElement, clientX: number, fromDragStart: boolean) => {
        const el = scrollerRef.current;
        const drag = dragRef.current;
        if (!el) return;
        const rect = rail.getBoundingClientRect();
        const max = el.scrollWidth - el.clientWidth;
        const thumbWidth = bar.thumb * rect.width;
        const travel = rect.width - thumbWidth;
        if (max <= 0 || travel <= 0) return;
        if (fromDragStart && drag) {
            const delta = clientX - drag.startX;
            el.scrollLeft = Math.min(max, Math.max(0, drag.startScroll + (delta / travel) * max));
            return;
        }
        const ratio = (clientX - rect.left - thumbWidth / 2) / travel;
        el.scrollLeft = Math.min(max, Math.max(0, ratio * max));
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
        const el = scrollerRef.current;
        const rail = event.currentTarget;
        if (!el) return;
        const rect = rail.getBoundingClientRect();
        const thumbWidth = bar.thumb * rect.width;
        const thumbLeft = bar.offset * (rect.width - thumbWidth);
        const x = event.clientX - rect.left;
        const onThumb = x >= thumbLeft && x <= thumbLeft + thumbWidth;
        if (!onThumb) scrollFromRail(rail, event.clientX, false);
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startScroll: el.scrollLeft,
        };
        rail.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
        if (dragRef.current?.pointerId !== event.pointerId) return;
        scrollFromRail(event.currentTarget, event.clientX, true);
    };

    const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
        if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
    };

    return (
        <div className="p-radio-explorer__filter-line">
            <span className="p-radio-explorer__filter-label">{label}</span>
            <div className="p-radio-explorer__filter-field">
                <div
                    ref={scrollerRef}
                    className="p-radio-explorer__filter-scroll"
                    role="tablist"
                    aria-label={label}
                >
                    <div
                        ref={contentRef}
                        className="p-radio-explorer__domestic-chips p-radio-explorer__filter-track"
                    >
                        {children}
                    </div>
                </div>
                {bar.visible ? (
                    <div
                        className="p-radio-explorer__filter-rail"
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                    >
                        <div
                            className="p-radio-explorer__filter-thumb"
                            style={{
                                width: `${bar.thumb * 100}%`,
                                left: `${bar.offset * (1 - bar.thumb) * 100}%`,
                            }}
                        />
                    </div>
                ) : null}
            </div>
        </div>
    );
}
