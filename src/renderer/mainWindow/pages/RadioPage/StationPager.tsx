import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';

const PAGE_SIZES = [30, 50, 100] as const;

interface StationPagerProps {
    page: number;
    pageSize: number;
    /** 已知总数。筛选条件对不上官方统计时为 null，这时靠本页是否到头来翻。 */
    total: number | null;
    isEnd: boolean;
    disabled?: boolean;
    onPage: (page: number) => void;
    onPageSize: (size: number) => void;
}

function pageWindow(current: number, pages: number): Array<number | 'gap'> {
    if (pages <= 7) {
        return Array.from({ length: pages }, (_, index) => index + 1);
    }
    const marks = [1, pages, current - 1, current, current + 1].filter(
        (value, index, all) => value >= 1 && value <= pages && all.indexOf(value) === index,
    );
    marks.sort((a, b) => a - b);
    const window: Array<number | 'gap'> = [];
    let previous = 0;
    for (const value of marks) {
        if (previous > 0 && value - previous > 1) window.push('gap');
        window.push(value);
        previous = value;
    }
    return window;
}

export default function StationPager({
    page,
    pageSize,
    total,
    isEnd,
    disabled = false,
    onPage,
    onPageSize,
}: StationPagerProps) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState('');
    const countedPages =
        total != null && total >= 0 ? Math.max(1, Math.ceil(total / pageSize)) : null;
    const totalPages = isEnd
        ? page
        : countedPages == null
          ? null
          : Math.max(countedPages, page + 1);
    const canPrev = page > 1 && !disabled;
    const canNext = !disabled && (totalPages == null ? !isEnd : page < totalPages);

    const go = (next: number) => {
        const bounded =
            totalPages == null ? Math.max(1, next) : Math.min(Math.max(1, next), totalPages);
        if (bounded !== page) onPage(bounded);
    };

    const jump = () => {
        const value = Number.parseInt(draft, 10);
        if (!Number.isFinite(value)) return;
        go(value);
        setDraft('');
    };

    return (
        <div className="p-radio-explorer__pager" role="navigation" aria-label={t('radio.page_nav')}>
            <span className="p-radio-explorer__pager-status">
                {totalPages != null
                    ? t('radio.page_status', { page, pages: totalPages })
                    : t('radio.page_current', { page })}
            </span>
            <div className="p-radio-explorer__pager-pages">
                <button
                    type="button"
                    disabled={!canPrev}
                    title={t('radio.page_first')}
                    onClick={() => go(1)}
                >
                    <ChevronsLeft size={16} />
                </button>
                <button
                    type="button"
                    disabled={!canPrev}
                    title={t('radio.page_prev')}
                    onClick={() => go(page - 1)}
                >
                    <ChevronLeft size={16} />
                </button>
                {totalPages != null ? (
                    pageWindow(page, totalPages).map((item, index) =>
                        item === 'gap' ? (
                            <span key={`gap-${index}`} className="p-radio-explorer__pager-gap">
                                …
                            </span>
                        ) : (
                            <button
                                key={item}
                                type="button"
                                disabled={disabled}
                                className={item === page ? 'is-active' : undefined}
                                aria-current={item === page ? 'page' : undefined}
                                onClick={() => go(item)}
                            >
                                {item}
                            </button>
                        ),
                    )
                ) : (
                    <button type="button" className="is-active" aria-current="page" disabled>
                        {page}
                    </button>
                )}
                <button
                    type="button"
                    disabled={!canNext}
                    title={t('radio.page_next')}
                    onClick={() => go(page + 1)}
                >
                    <ChevronRight size={16} />
                </button>
                <button
                    type="button"
                    disabled={totalPages == null || !canNext}
                    title={t('radio.page_last')}
                    onClick={() => {
                        if (totalPages != null) go(totalPages);
                    }}
                >
                    <ChevronsRight size={16} />
                </button>
            </div>
            <label className="p-radio-explorer__pager-size">
                <span>{t('radio.page_size')}</span>
                <select
                    value={pageSize}
                    disabled={disabled}
                    onChange={(event) => onPageSize(Number(event.target.value))}
                >
                    {PAGE_SIZES.map((size) => (
                        <option key={size} value={size}>
                            {size}
                        </option>
                    ))}
                </select>
            </label>
            <form
                className="p-radio-explorer__pager-jump"
                onSubmit={(event) => {
                    event.preventDefault();
                    jump();
                }}
            >
                <input
                    inputMode="numeric"
                    value={draft}
                    disabled={disabled}
                    aria-label={t('radio.page_jump')}
                    placeholder={t('radio.page_jump')}
                    onChange={(event) => setDraft(event.target.value.replace(/\D/g, ''))}
                />
                <button type="submit" disabled={disabled || draft.length === 0}>
                    {t('radio.page_go')}
                </button>
            </form>
        </div>
    );
}
