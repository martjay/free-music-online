import type { ContextMenuEntry } from '../../ui/ContextMenu';
import i18n from '@infra/i18n/renderer';

export interface RadioProbeMenuContext {
    onFailed: () => void;
    onAll: () => void;
    failedDisabled?: boolean;
    allDisabled?: boolean;
}

export function RadioProbeMenu(ctx: RadioProbeMenuContext): ContextMenuEntry[] {
    return [
        {
            id: 'probe-failed',
            label: i18n.t('radio.probe_failed_only'),
            disabled: ctx.failedDisabled,
            onClick: ctx.onFailed,
        },
        {
            id: 'probe-all',
            label: i18n.t('radio.probe_retest_all'),
            disabled: ctx.allDisabled,
            onClick: ctx.onAll,
        },
    ];
}
