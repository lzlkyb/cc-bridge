import { createContext, useContext } from 'react';
import { Icon } from '../../components/ui/icon';
export const PreviewWindowContext = createContext({ proposal: true, native: false, zoom: () => {}, minimize: () => {}, close: () => {} });
export function TitleBarControls() {
  const state = useContext(PreviewWindowContext);
  if (state.proposal) return null;
  const cls = 'flex items-center justify-center w-8 h-8 rounded-lg hover:bg-accent active:scale-95';
  return <div className="flex items-center gap-0.5" data-preview-controls>
    <button className={cls} aria-label="最小化" onClick={state.minimize}><Icon name="minimize" size={16}/></button>
    <button className={cls} aria-label="最大化" onClick={state.zoom}><Icon name="maximize" size={16}/></button>
    <button className={cls} aria-label="关闭窗口" onClick={state.close}><Icon name="close" size={16}/></button>
  </div>;
}
