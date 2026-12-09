import '@infra/tauriBridge/autoInject';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import bootstrapAuxiliaryWindow from '../bootstrap/auxiliaryWindow';
import App from './App';

// 桌面歌词必须整窗透出桌面。global.scss 给 html 铺了主题底色（rgb(18,18,18)），
// 只在歌词窗这一侧把它关掉，否则窗口永远是一块不透明的矩形。
document.documentElement.dataset.window = 'lyric';
document.body.dataset.window = 'lyric';

const container = document.getElementById('root')!;
const root = createRoot(container);

bootstrapAuxiliaryWindow()
    .then(() => {
        root.render(
            <StrictMode>
                <App />
            </StrictMode>,
        );
    })
    .catch((err) => {
        console.error('[LyricWindow Bootstrap Failed]', err);
    });
