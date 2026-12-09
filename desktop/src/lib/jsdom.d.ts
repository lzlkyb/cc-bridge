/*
 * `mobileWeb.test.ts` 直接用 jsdom 本体（要开几个源各不相同的窗口，vitest 的 jsdom 环境给不了），
 * 而 jsdom 自带的不带类型声明；也不为一份测试去装 `@types/jsdom`。
 * 这里只补那份测试用到的切面：`window` 上被测试改写或读取的几个成员，类型按测试里的用法写，
 * 不是浏览器窗口的完整定义。
 */
declare module "jsdom" {
  export class VirtualConsole {
    on(event: "jsdomError" | "error", listener: (...args: never[]) => void): this;
  }

  export class JSDOM {
    constructor(
      html: string,
      options: {
        url?: string;
        runScripts: "outside-only";
        pretendToBeVisual: boolean;
        virtualConsole: VirtualConsole;
      },
    );
    readonly window: PhoneWindow;
    close(): void;
  }

  export interface PhoneWindow {
    Event: typeof Event;
    WheelEvent: typeof WheelEvent;
    EventTarget: typeof EventTarget;
    PopStateEvent: typeof PopStateEvent;
    dispatchEvent(event: Event): boolean;
    document: Document;
    navigator: Navigator;
    location: { hash: string; pathname: string };
    history: History;
    localStorage: Storage;
    fetch: unknown;
    setTimeout: (fn: () => void, ms?: number, ...rest: unknown[]) => unknown;
    scrollTo: () => void;
    eval(code: string): void;
    close(): void;
  }
}
