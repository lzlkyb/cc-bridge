#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <objidl.h>
#include <gdiplus.h>
#include <uxtheme.h>
#include <algorithm>
#include <cwchar>
#include <new>

// NSIS's Unicode stub is x86 even when the application payload is x64.
#pragma comment(linker, "/EXPORT:CcbBindInstaller=_CcbBindInstaller")
#pragma comment(linker, "/EXPORT:CcbInit=_CcbInit@16")
#pragma comment(linker, "/EXPORT:CcbPlace=_CcbPlace@20")
#pragma comment(linker, "/EXPORT:CcbStyle=_CcbStyle@12")
#pragma comment(linker, "/EXPORT:CcbFont=_CcbFont@8")
#pragma comment(linker, "/EXPORT:CcbDirectory=_CcbDirectory@16")
#pragma comment(linker, "/EXPORT:CcbClose=_CcbClose@12")
#pragma comment(linker, "/EXPORT:CcbShutdown=_CcbShutdown@0")

namespace {
using namespace Gdiplus;

constexpr COLORREF ink = RGB(15, 23, 42);
constexpr COLORREF muted = RGB(60, 75, 98);
constexpr COLORREF accent = RGB(79, 70, 229);
constexpr COLORREF edge = RGB(219, 225, 238);
constexpr COLORREF white = RGB(255, 255, 255);
constexpr COLORREF cardFill = RGB(252, 253, 255);
constexpr COLORREF inset = RGB(241, 246, 253);
constexpr COLORREF warningText = RGB(170, 80, 9);
constexpr COLORREF warningFill = RGB(254, 246, 235);
constexpr COLORREF errorText = RGB(158, 36, 36);
constexpr COLORREF errorFill = RGB(246, 239, 241);
constexpr UINT stepMessage = WM_APP + 40;
constexpr UINT closeMessage = WM_APP + 41;
constexpr int detailsId = 1027; // MUI InstallFiles "Show Details" button
constexpr int directoryBrowseId = 1001;
constexpr int directoryEditId = 1019;
constexpr int spaceAvailableId = 1024;
constexpr int directoryCardHeight = 109;
constexpr int diskWarningHeight = 28;
constexpr int nsisNotEnoughSpace = 2;
constexpr UINT_PTR progressTimer = 0xCCB1;
constexpr double progressDurationMs = 180;

enum class Role : UINT_PTR {
    Shell = 1, Page, Primary, Install, Button, Link, Check, Details, Progress, Log, Edit,
    Ink, Muted, Percent, Step, Folder, Success, Warning, WarningText, Error, Art, Rule,
    Directory, DiskSpace, DiskWarning,
};
struct RoleName {
    const wchar_t* name;
    Role role;
};
constexpr RoleName roles[] = {
    {L"page", Role::Page}, {L"primary", Role::Primary}, {L"install", Role::Install},
    {L"button", Role::Button}, {L"link", Role::Link}, {L"check", Role::Check},
    {L"details", Role::Details}, {L"progress", Role::Progress}, {L"log", Role::Log},
    {L"edit", Role::Edit}, {L"ink", Role::Ink}, {L"muted", Role::Muted},
    {L"percent", Role::Percent}, {L"step", Role::Step}, {L"folder", Role::Folder},
    {L"success", Role::Success}, {L"warning", Role::Warning},
    {L"warningText", Role::WarningText}, {L"error", Role::Error},
    {L"art", Role::Art}, {L"rule", Role::Rule},
    {L"diskSpace", Role::DiskSpace}, {L"diskWarning", Role::DiskWarning},
};

// Prefix of the NSIS plug-in ABI's exec_flags_t, through GetInstDirError.
struct NsisExecFlags {
    int autoclose;
    int all_user_var;
    int exec_error;
    int abort;
    int exec_reboot;
    int reboot_called;
    int deprecated_insttype;
    int plugin_api_version;
    int silent;
    int instdir_error;
};
struct NsisPluginContext {
    const NsisExecFlags* flags;
};
const NsisExecFlags* installerFlags;

ULONG_PTR graphicsToken;
bool bufferedPaint;
int railWidth;
wchar_t closeCaption[64];

struct Progress {
    HWND label;
    int percent = 0;
    double from = 0;
    double target = 0;
    double shown = 0;
    ULONGLONG started = 0;
    bool animating = false;
};

struct DirectoryCard {
    HWND warning;
    HWND note;
    HWND shortcut;
    bool lowSpace = false;
};

struct InstallerFontStyle {
    const wchar_t* name;
    int points;
    int weight;
};
constexpr InstallerFontStyle fontStyles[] = {
    {L"title", 20, FW_BOLD}, {L"body", 10, FW_NORMAL}, {L"small", 9, FW_NORMAL},
    {L"action", 10, FW_SEMIBOLD}, {L"version", 34, FW_SEMIBOLD},
};
struct ControlFont {
    const InstallerFontStyle& style;
    HFONT handle = nullptr;
    UINT dpi = 0;
};

bool DiskSpaceLow() {
    return installerFlags && installerFlags->instdir_error == nsisNotEnoughSpace;
}

bool HighContrast() {
    HIGHCONTRASTW settings{sizeof(settings)};
    return SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(settings), &settings, 0)
        && (settings.dwFlags & HCF_HIGHCONTRASTON);
}

int Dips(HWND window, int pixels) {
    return MulDiv(pixels, GetDpiForWindow(window), 96);
}

void ScaleControlFont(HWND window, ControlFont& font) {
    const UINT dpi = GetDpiForWindow(window);
    if (!dpi || dpi == font.dpi) return;
    HFONT scaled = CreateFontW(-MulDiv(font.style.points, dpi, 72), 0, 0, 0, font.style.weight,
        FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
        DEFAULT_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    if (!scaled) return;
    SendMessageW(window, WM_SETFONT, reinterpret_cast<WPARAM>(scaled), TRUE);
    if (font.handle) DeleteObject(font.handle);
    font.handle = scaled;
    font.dpi = dpi;
}

LRESULT CALLBACK FontSubclass(HWND window, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
    auto* font = reinterpret_cast<ControlFont*>(data);
    if (msg == WM_NCDESTROY) {
        RemoveWindowSubclass(window, FontSubclass, id);
        const LRESULT result = DefSubclassProc(window, msg, wp, lp);
        if (font->handle) DeleteObject(font->handle);
        delete font;
        return result;
    }
    const LRESULT result = DefSubclassProc(window, msg, wp, lp);
    // The dialog manager scales the native layout before the child receives this notification.
    if (msg == WM_DPICHANGED_AFTERPARENT) ScaleControlFont(window, *font);
    return result;
}

Color ColorOf(COLORREF color) {
    return Color(GetRValue(color), GetGValue(color), GetBValue(color));
}

void Fill(HDC dc, const RECT& rect, COLORREF color) {
    SetDCBrushColor(dc, color);
    FillRect(dc, &rect, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
}

void RoundBox(Graphics& graphics, RectF rect, float radius, COLORREF fill, COLORREF border = CLR_INVALID) {
    if (rect.Width <= 0 || rect.Height <= 0) return;
    const float diameter = std::min(radius * 2, std::min(rect.Width, rect.Height));
    GraphicsPath path;
    path.AddArc(rect.X, rect.Y, diameter, diameter, 180, 90);
    path.AddArc(rect.GetRight() - diameter, rect.Y, diameter, diameter, 270, 90);
    path.AddArc(rect.GetRight() - diameter, rect.GetBottom() - diameter, diameter, diameter, 0, 90);
    path.AddArc(rect.X, rect.GetBottom() - diameter, diameter, diameter, 90, 90);
    path.CloseFigure();
    if (fill != CLR_INVALID) {
        SolidBrush brush(ColorOf(fill));
        graphics.FillPath(&brush, &path);
    }
    if (border != CLR_INVALID) {
        Pen pen(ColorOf(border), 1);
        graphics.DrawPath(&pen, &path);
    }
}

void PaintWhaleLight(Graphics& graphics, PointF center, float radiusX, float radiusY, Color tint) {
    GraphicsPath ellipse;
    ellipse.AddEllipse(center.X - radiusX, center.Y - radiusY, radiusX * 2, radiusY * 2);
    PathGradientBrush glow(&ellipse);
    glow.SetCenterPoint(center);
    glow.SetCenterColor(tint);
    Color fade(0, tint.GetR(), tint.GetG(), tint.GetB());
    INT count = 1;
    glow.SetSurroundColors(&fade, &count);
    graphics.FillPath(&glow, &ellipse);
}

// Paint every child against the same gradient coordinates to avoid seams around text and controls.
void PaintGlass(HWND window, HDC dc, const RECT& bounds) {
    if (HighContrast()) {
        Fill(dc, bounds, GetSysColor(COLOR_WINDOW));
        return;
    }
    HWND root = GetAncestor(window, GA_ROOT);
    POINT origin{};
    MapWindowPoints(window, root, &origin, 1);
    RECT client{};
    GetClientRect(root, &client);
    const float split = static_cast<float>(Dips(root, railWidth) - origin.x);
    const float top = static_cast<float>(-origin.y);
    const float height = static_cast<float>(client.bottom);
    if (height <= 0) return;
    Graphics graphics(dc);
    LinearGradientBrush panel(PointF(0, top), PointF(0, top + height),
        ColorOf(white), ColorOf(RGB(246, 248, 252)));
    graphics.FillRectangle(&panel, split, top, static_cast<float>(client.right) - split - origin.x, height);
    if (split < 0) return;
    const RectF railBounds(static_cast<float>(-origin.x), top, static_cast<float>(Dips(root, railWidth)), height);
    LinearGradientBrush rail(PointF(0, top), PointF(0, top + height), ColorOf(RGB(251, 253, 255)), ColorOf(white));
    graphics.FillRectangle(&rail, railBounds);
    const GraphicsState clip = graphics.Save();
    graphics.SetClip(railBounds, CombineModeIntersect);
    const float scale = GetDpiForWindow(root) / 96.f;
    const float centerX = railBounds.X + railBounds.Width / 2;
    const float centerY = top + 132 * scale;
    PaintWhaleLight(graphics, PointF(centerX - 13 * scale, centerY + 15 * scale), 122 * scale, 100 * scale, Color(120, 177, 219, 247));
    PaintWhaleLight(graphics, PointF(centerX + 20 * scale, centerY - 22 * scale), 106 * scale, 86 * scale, Color(92, 191, 182, 245));
    graphics.Restore(clip);
    Pen divider(ColorOf(edge), 1);
    graphics.DrawLine(&divider, split - .5f, top, split - .5f, top + height);
}

void PaintText(HWND window, HDC dc, RECT rect, COLORREF color, UINT flags) {
    wchar_t label[1024];
    int length = GetWindowTextW(window, label, ARRAYSIZE(label));
    if (flags & DT_PATH_ELLIPSIS) {
        // A trailing separator otherwise makes DrawText preserve an empty final component.
        while (length > 3 && label[length - 1] == L'\\') label[--length] = L'\0';
    }
    HFONT font = reinterpret_cast<HFONT>(SendMessageW(window, WM_GETFONT, 0, 0));
    HGDIOBJ oldFont = font ? SelectObject(dc, font) : nullptr;
    SetTextColor(dc, color);
    SetBkMode(dc, TRANSPARENT);
    DrawTextW(dc, label, length, &rect, flags);
    if (oldFont) SelectObject(dc, oldFont);
}

void AdvanceProgress(HWND window, Progress& progress, ULONGLONG now) {
    const double elapsed = std::min(1.0, (now - progress.started) / progressDurationMs);
    const double remaining = 1 - elapsed;
    progress.shown = progress.target - (progress.target - progress.from) * remaining * remaining * remaining;
    if (elapsed == 1.0) {
        KillTimer(window, progressTimer);
        progress.animating = false;
    }
}

void SyncProgress(HWND window, Progress& progress) {
    PBRANGE range{};
    SendMessageW(window, PBM_GETRANGE, 0, reinterpret_cast<LPARAM>(&range));
    const int position = static_cast<int>(SendMessageW(window, PBM_GETPOS, 0, 0));
    const int span = range.iHigh - range.iLow;
    if (span <= 0) return;
    const int offset = std::clamp(position - range.iLow, 0, span);
    const int percent = static_cast<int>(static_cast<LONGLONG>(offset) * 100 / span);
    if (percent != progress.percent) {
        wchar_t text[6];
        swprintf_s(text, L"%d%%", percent);
        SetWindowTextW(progress.label, text);
        progress.percent = percent;
    }

    const double value = static_cast<double>(offset) / span;
    if (value == progress.target) return;
    const ULONGLONG now = GetTickCount64();
    if (progress.animating) AdvanceProgress(window, progress, now);
    progress.from = progress.shown;
    progress.target = value;
    progress.started = now;
    BOOL animate = TRUE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animate, 0);
    if (animate && value > progress.shown &&
        (progress.animating || SetTimer(window, progressTimer, 15, nullptr))) {
        progress.animating = true;
    } else {
        KillTimer(window, progressTimer);
        progress.animating = false;
        progress.shown = value;
        InvalidateRect(window, nullptr, FALSE);
    }
}

bool FocusVisible(HWND window) {
    return GetFocus() == window && !(SendMessageW(window, WM_QUERYUISTATE, 0, 0) & UISF_HIDEFOCUS);
}

bool IsButton(Role role) {
    return role >= Role::Primary && role <= Role::Details;
}

bool DetailsOpen(HWND log) {
    return (GetWindowLongW(log, GWL_STYLE) & WS_VISIBLE) != 0;
}

void PaintButton(HWND window, HDC dc, RECT bounds, Role role, HWND details) {
    const bool highContrast = HighContrast();
    const COLORREF foreground = highContrast ? GetSysColor(COLOR_WINDOWTEXT) : ink;
    const COLORREF highlight = highContrast ? GetSysColor(COLOR_HIGHLIGHT) : accent;
    const bool enabled = IsWindowEnabled(window) != FALSE;
    const bool primary = role == Role::Primary || role == Role::Install;
    const LRESULT state = SendMessageW(window, BM_GETSTATE, 0, 0);
    POINT cursor{};
    GetCursorPos(&cursor);
    const bool hovered = enabled && WindowFromPoint(cursor) == window;
    const bool pressed = enabled && (state & BST_PUSHED);
    const float scale = GetDpiForWindow(window) / 96.f;
    const float width = bounds.right / scale;
    const float height = bounds.bottom / scale;
    const float middle = height / 2;
    COLORREF color = foreground;
    UINT align = DT_CENTER;
    {
        Graphics graphics(dc);
        graphics.SetSmoothingMode(SmoothingModeAntiAlias);
        graphics.ScaleTransform(scale, scale);
        if (role == Role::Check) {
            const bool checked = SendMessageW(window, BM_GETCHECK, 0, 0) == BST_CHECKED;
            RoundBox(graphics, RectF(1, middle - 8, 15, 15), 2, checked ? highlight : white,
                checked || hovered ? highlight : RGB(144, 154, 174));
            if (checked) {
                Pen mark(ColorOf(highContrast ? GetSysColor(COLOR_HIGHLIGHTTEXT) : white), 1.8f);
                const PointF points[]{{4.4f, middle - .8f}, {7.5f, middle + 2.3f}, {12.7f, middle - 3.6f}};
                graphics.DrawLines(&mark, points, ARRAYSIZE(points));
            }
            bounds.left += Dips(window, 24);
            align = DT_LEFT;
        } else if (role == Role::Details) {
            SolidBrush triangle(ColorOf(hovered ? highlight : foreground));
            const PointF open[]{{1, middle - 3}, {8, middle - 3}, {4.5f, middle + 3}};
            const PointF closed[]{{2, middle - 4}, {2, middle + 4}, {8, middle}};
            graphics.FillPolygon(&triangle, DetailsOpen(details) ? open : closed, 3);
            bounds.left += Dips(window, 13);
            align = DT_LEFT;
            color = hovered ? highlight : (highContrast ? foreground : muted);
        } else if (role == Role::Link) {
            if (hovered) RoundBox(graphics, RectF(1, 1, width - 2, height - 2), 7, RGB(239, 243, 255));
            color = highContrast ? foreground : accent;
        } else {
            COLORREF fill = !enabled ? inset : RGB(248, 251, 255);
            COLORREF border = edge;
            if (primary && enabled) {
                fill = border = highContrast ? highlight : pressed ? RGB(62, 53, 192)
                    : hovered ? RGB(67, 56, 214) : accent;
                color = highContrast ? GetSysColor(COLOR_HIGHLIGHTTEXT) : white;
            } else if (hovered || pressed) {
                fill = RGB(239, 243, 255);
                border = RGB(190, 194, 242);
            } else if (!enabled) {
                color = highContrast ? GetSysColor(COLOR_GRAYTEXT) : muted;
            }
            if (highContrast && !(primary && enabled)) {
                fill = GetSysColor(COLOR_BTNFACE);
                border = GetSysColor(COLOR_BTNTEXT);
            }
            RoundBox(graphics, RectF(.7f, .7f, width - 1.4f, height - 1.4f), 10, fill, border);
            if (role == Role::Install && enabled) {
                Pen arrow(ColorOf(color), 1.2f);
                const PointF head[]{{width - 23, middle - 3.5f}, {width - 19, middle}, {width - 23, middle + 3.5f}};
                graphics.DrawLines(&arrow, head, ARRAYSIZE(head));
                graphics.DrawLine(&arrow, width - 29, middle, width - 19, middle);
                bounds.right -= Dips(window, 23);
            }
        }
    }
    PaintText(window, dc, bounds, color, align | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_HIDEPREFIX);
    if (FocusVisible(window)) {
        Graphics graphics(dc);
        graphics.SetSmoothingMode(SmoothingModeAntiAlias);
        graphics.ScaleTransform(scale, scale);
        const float radius = role == Role::Check || role == Role::Details ? 3.f : 7.f;
        RoundBox(graphics, RectF(3, 3, width - 6, height - 6), radius, CLR_INVALID, primary ? color : highlight);
    }
}

void PaintControl(HWND window, HDC dc, Role role, DWORD_PTR data) {
    RECT bounds{};
    GetClientRect(window, &bounds);
    if (role == Role::Link || role == Role::Edit || role == Role::DiskSpace ||
        role == Role::DiskWarning || (role == Role::Ink && data) || (role == Role::Folder && !data)) {
        Fill(dc, bounds, HighContrast() ? GetSysColor(COLOR_WINDOW) : cardFill);
    } else {
        PaintGlass(window, dc, bounds);
    }
    if (IsButton(role)) {
        PaintButton(window, dc, bounds, role, reinterpret_cast<HWND>(data));
        return;
    }
    if (role == Role::Rule) {
        Fill(dc, bounds, HighContrast() ? GetSysColor(COLOR_WINDOWTEXT) : edge);
        return;
    }

    const float scale = GetDpiForWindow(window) / 96.f;
    const float width = bounds.right / scale;
    const float height = bounds.bottom / scale;
    const bool highContrast = HighContrast();
    const COLORREF foreground = highContrast ? GetSysColor(COLOR_WINDOWTEXT) : ink;
    const COLORREF highlight = highContrast ? GetSysColor(COLOR_HIGHLIGHT) : accent;
    const COLORREF secondary = highContrast ? foreground : muted;
    COLORREF color = foreground;
    UINT flags = DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | DT_END_ELLIPSIS;
    const bool active = role == Role::Step && data != 0;
    {
        Graphics graphics(dc);
        graphics.SetSmoothingMode(SmoothingModeAntiAlias);
        graphics.ScaleTransform(scale, scale);
        if (role == Role::Progress) {
            const COLORREF track = highContrast ? GetSysColor(COLOR_BTNSHADOW) : RGB(227, 226, 252);
            RoundBox(graphics, RectF(0, 0, width, height), 3, track);
            const auto& progress = *reinterpret_cast<const Progress*>(data);
            RoundBox(graphics, RectF(0, 0, width * static_cast<float>(progress.shown), height), 3, highlight);
            return;
        }
        if (role == Role::Folder) {
            Pen folder(ColorOf(data ? secondary : highlight), 1.5f);
            const PointF points[]{{2, 4}, {7, 4}, {9, 6}, {15, 6}, {15, 15}, {2, 15}, {2, 4}};
            graphics.DrawLines(&folder, points, ARRAYSIZE(points));
            return;
        }
        if (role == Role::Success) {
            const COLORREF success = highContrast ? foreground : RGB(21, 113, 59);
            RoundBox(graphics, RectF(0, 0, width, height), 11, highContrast ? GetSysColor(COLOR_WINDOW) : RGB(224, 245, 233));
            Pen mark(ColorOf(success), 1.7f);
            const PointF points[]{{12, 18}, {16, 22}, {24, 14}};
            graphics.DrawLines(&mark, points, ARRAYSIZE(points));
            return;
        }
        if (role == Role::Art) {
            Pen line(ColorOf(highContrast ? foreground : RGB(194, 207, 232)), .8f);
            const PointF upper[]{{0, 30}, {41, 30}, {61, 52}};
            const PointF lower[]{{108, 79}, {127, 97}, {168, 97}};
            graphics.DrawLines(&line, upper, ARRAYSIZE(upper));
            graphics.DrawLines(&line, lower, ARRAYSIZE(lower));
        } else if (role == Role::Error || role == Role::Warning) {
            color = highContrast ? foreground : role == Role::Error ? errorText : warningText;
            const COLORREF fill = highContrast ? GetSysColor(COLOR_WINDOW) : role == Role::Error ? errorFill : warningFill;
            const COLORREF border = highContrast ? foreground : role == Role::Error ? RGB(238, 193, 194) : RGB(248, 219, 179);
            RoundBox(graphics, RectF(.5f, .5f, width - 1, height - 1), 10, fill, border);
            Pen shield(ColorOf(color), 1.3f);
            const PointF outline[]{{18, 17}, {24, 15}, {30, 17}, {30, 22}, {28, 26}, {24, 29}, {20, 26}, {18, 22}, {18, 17}};
            graphics.DrawLines(&shield, outline, ARRAYSIZE(outline));
            graphics.DrawLine(&shield, 24.f, 18.5f, 24.f, 22.f);
            graphics.DrawLine(&shield, 24, 24, 24, 25);
            if (role == Role::Warning) return;
            bounds.left += Dips(window, 41);
            bounds.top += Dips(window, 14);
            bounds.right -= Dips(window, 12);
            flags = DT_WORDBREAK | DT_NOPREFIX;
        } else if (role == Role::Step) {
            color = active ? highlight : secondary;
            SolidBrush dot(ColorOf(color));
            graphics.FillEllipse(&dot, 0.f, height / 2 - 3, 6.f, 6.f);
            bounds.left += Dips(window, 12);
        }
    }
    if (role == Role::Art) {
        const int size = Dips(window, 116);
        DrawIconEx(dc, (bounds.right - size) / 2, 0, reinterpret_cast<HICON>(data), size, size, 0, nullptr, DI_NORMAL);
        return;
    }
    if (role == Role::Muted) color = secondary;
    if (role == Role::Edit) {
        color = secondary;
        flags = DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | DT_PATH_ELLIPSIS;
    }
    if (role == Role::DiskSpace) color = data && DiskSpaceLow() && !highContrast ? errorText : secondary;
    if (role == Role::DiskWarning) color = highContrast ? foreground : errorText;
    if (role == Role::Percent) {
        color = highlight;
        flags = DT_RIGHT | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX;
    }
    if (role == Role::WarningText) {
        Fill(dc, bounds, highContrast ? GetSysColor(COLOR_WINDOW) : warningFill);
        color = highContrast ? foreground : warningText;
        flags = DT_WORDBREAK | DT_NOPREFIX;
    }
    PaintText(window, dc, bounds, color, flags);
}

LRESULT CALLBACK PaintSubclass(HWND window, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data);

void OffsetDirectoryOption(HWND child, HWND page, int delta) {
    if (!child) return;
    RECT rect{};
    GetWindowRect(child, &rect);
    POINT origin{rect.left, rect.top};
    MapWindowPoints(HWND_DESKTOP, page, &origin, 1);
    SetWindowPos(child, nullptr, origin.x, origin.y + delta, 0, 0, SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER);
}

void RefreshDirectoryCard(HWND window, DirectoryCard& card) {
    const bool lowSpace = DiskSpaceLow();
    if (card.lowSpace == lowSpace) return;
    card.lowSpace = lowSpace;
    const int delta = Dips(window, diskWarningHeight) * (lowSpace ? 1 : -1);
    OffsetDirectoryOption(card.shortcut, window, delta);
    OffsetDirectoryOption(card.note, window, delta);
    ShowWindow(card.warning, lowSpace ? SW_SHOWNA : SW_HIDE);
    InvalidateRect(GetDlgItem(window, spaceAvailableId), nullptr, FALSE);
    InvalidateRect(window, nullptr, TRUE);
}

LRESULT CALLBACK DirectoryActivationSubclass(HWND window, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
    if (msg == WM_ACTIVATE && LOWORD(wp) != WA_INACTIVE && DiskSpaceLow()) {
        HWND page = reinterpret_cast<HWND>(data);
        if (GetParent(page) == window && IsWindowVisible(page)) {
            HWND edit = GetDlgItem(page, directoryEditId);
            if (GetWindowLongW(edit, GWL_STYLE) & ES_READONLY) {
                // A locked upgrade path cannot generate its own edit notification after space is freed.
                PostMessageW(page, WM_COMMAND, MAKEWPARAM(directoryEditId, EN_CHANGE), reinterpret_cast<LPARAM>(edit));
            }
        }
    }
    if (msg == WM_NCDESTROY) RemoveWindowSubclass(window, DirectoryActivationSubclass, id);
    return DefSubclassProc(window, msg, wp, lp);
}

LRESULT CALLBACK SurfaceSubclass(HWND window, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
    auto* directory = id == static_cast<UINT_PTR>(Role::Directory) ? reinterpret_cast<DirectoryCard*>(data) : nullptr;
    if (msg == WM_ERASEBKGND || msg == WM_PRINTCLIENT) {
        RECT bounds{};
        GetClientRect(window, &bounds);
        HDC dc = reinterpret_cast<HDC>(wp);
        const int saved = SaveDC(dc);
        IntersectClipRect(dc, 0, 0, bounds.right, bounds.bottom);
        PaintGlass(window, dc, bounds);
        if (directory) {
            // The directory input and browse button are native sibling controls over this card.
            const float scale = GetDpiForWindow(window) / 96.f;
            const float width = bounds.right / scale;
            const float height = static_cast<float>(directoryCardHeight + (directory->lowSpace ? diskWarningHeight : 0));
            const bool highContrast = HighContrast();
            const COLORREF border = highContrast ? GetSysColor(COLOR_WINDOWTEXT) : directory->lowSpace ? RGB(232, 185, 187) : edge;
            Graphics graphics(dc);
            graphics.SetSmoothingMode(SmoothingModeAntiAlias);
            graphics.ScaleTransform(scale, scale);
            RoundBox(graphics, RectF(.5f, 5.5f, width - 1, height - 1), 12,
                highContrast ? GetSysColor(COLOR_WINDOW) : cardFill, border);
            if (!highContrast) RoundBox(graphics, RectF(1.5f, 6.5f, width - 3, height - 3), 11, CLR_INVALID, white);
            Pen line(ColorOf(highContrast ? border : edge), 1);
            graphics.DrawLine(&line, 16.f, 75.5f, width - 16, 75.5f);
        }
        RestoreDC(dc, saved);
        return 1;
    }
    if (msg == WM_CTLCOLOREDIT || msg == WM_CTLCOLORSTATIC) {
        HWND control = reinterpret_cast<HWND>(lp);
        if (GetWindowSubclass(control, PaintSubclass, static_cast<UINT_PTR>(Role::Edit), nullptr)) {
            HDC dc = reinterpret_cast<HDC>(wp);
            SetTextColor(dc, HighContrast() ? GetSysColor(COLOR_WINDOWTEXT) : muted);
            SetBkColor(dc, HighContrast() ? GetSysColor(COLOR_WINDOW) : cardFill);
            SetDCBrushColor(dc, GetBkColor(dc));
            return reinterpret_cast<LRESULT>(GetStockObject(DC_BRUSH));
        }
    }
    if (msg == WM_COMMAND && LOWORD(wp) == detailsId && HIWORD(wp) == BN_CLICKED) {
        HWND button = GetDlgItem(window, detailsId);
        DWORD_PTR logHandle = 0;
        if (GetWindowSubclass(button, PaintSubclass, static_cast<UINT_PTR>(Role::Details), &logHandle)) {
            HWND log = reinterpret_cast<HWND>(logHandle);
            ShowWindow(log, DetailsOpen(log) ? SW_HIDE : SW_SHOWNA);
            InvalidateRect(button, nullptr, FALSE);
            return 0;
        }
    }
    if (directory && msg == WM_COMMAND &&
        ((LOWORD(wp) == directoryEditId && HIWORD(wp) == EN_CHANGE) ||
         (LOWORD(wp) == directoryBrowseId && HIWORD(wp) == BN_CLICKED))) {
        // NSIS recalculates space on an edit and when the system folder picker returns.
        const LRESULT result = DefSubclassProc(window, msg, wp, lp);
        RefreshDirectoryCard(window, *directory);
        return result;
    }
    if (msg == WM_NCDESTROY) {
        RemoveWindowSubclass(window, SurfaceSubclass, id);
        delete directory;
    }
    return DefSubclassProc(window, msg, wp, lp);
}

LRESULT CALLBACK PaintSubclass(HWND window, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
    const Role role = static_cast<Role>(id);
    if (msg == WM_NCDESTROY) {
        if (role == Role::Progress) {
            KillTimer(window, progressTimer);
            delete reinterpret_cast<Progress*>(data);
        }
        RemoveWindowSubclass(window, PaintSubclass, id);
        return DefSubclassProc(window, msg, wp, lp);
    }
    if (role == Role::Edit && (GetFocus() == window ||
        (msg != WM_PAINT && msg != WM_PRINTCLIENT && msg != WM_ERASEBKGND))) {
        // Preserve the EDIT's caret, scrolling, selection and clipboard behavior while editing.
        const LRESULT result = DefSubclassProc(window, msg, wp, lp);
        if (msg == WM_SETFOCUS || msg == WM_KILLFOCUS || msg == WM_SETTEXT) InvalidateRect(window, nullptr, FALSE);
        return result;
    }
    if (role == Role::Log) {
        if (msg == WM_SIZE) {
            RECT rect{};
            GetClientRect(window, &rect);
            HRGN clip = CreateRoundRectRgn(0, 0, rect.right + 1, rect.bottom + 1, Dips(window, 16), Dips(window, 16));
            if (clip && !SetWindowRgn(window, clip, TRUE)) DeleteObject(clip);
            ListView_SetColumnWidth(window, 0, LVSCW_AUTOSIZE_USEHEADER);
        }
        return DefSubclassProc(window, msg, wp, lp);
    }
    if (msg == WM_ERASEBKGND) return 1;
    if (msg == WM_PAINT || msg == WM_PRINTCLIENT) {
        PAINTSTRUCT paint{};
        HDC dc = msg == WM_PAINT ? BeginPaint(window, &paint) : reinterpret_cast<HDC>(wp);
        RECT bounds{};
        GetClientRect(window, &bounds);
        HDC bufferDc = nullptr;
        HPAINTBUFFER buffer = bufferedPaint && msg == WM_PAINT
            ? BeginBufferedPaint(dc, &bounds, BPBF_COMPATIBLEBITMAP, nullptr, &bufferDc) : nullptr;
        HDC target = buffer ? bufferDc : dc;
        // Present the background and the foreground together so a frame never shows an empty track.
        const int saved = SaveDC(target);
        IntersectClipRect(target, 0, 0, bounds.right, bounds.bottom);
        PaintControl(window, target, role, data);
        RestoreDC(target, saved);
        if (buffer) EndBufferedPaint(buffer, TRUE);
        if (msg == WM_PAINT) EndPaint(window, &paint);
        return 0;
    }
    if (role == Role::Progress && msg == WM_TIMER && wp == progressTimer) {
        auto& progress = *reinterpret_cast<Progress*>(data);
        if (progress.animating) {
            AdvanceProgress(window, progress, GetTickCount64());
            InvalidateRect(window, nullptr, FALSE);
        }
        return 0;
    }
    if (role == Role::Step && msg == stepMessage) {
        const DWORD_PTR active = wp == static_cast<WPARAM>(lp);
        if (active != data) {
            SetWindowSubclass(window, PaintSubclass, id, active);
            InvalidateRect(window, nullptr, FALSE);
        }
        return 0;
    }
    if (msg == closeMessage) {
        SetWindowTextW(window, closeCaption);
        ShowWindow(reinterpret_cast<HWND>(lp), SW_HIDE);
        return 0;
    }
    if (msg == WM_MOUSEMOVE && IsButton(role)) {
        TRACKMOUSEEVENT mouse{sizeof(mouse), TME_LEAVE, window, 0};
        TrackMouseEvent(&mouse);
    }
    if (msg == WM_SETTEXT && !IsButton(role) && role != Role::Progress) {
        // STATIC paints synchronously on WM_SETTEXT. Store the new text and use our buffered paint.
        const LRESULT result = DefWindowProcW(window, msg, wp, lp);
        InvalidateRect(window, nullptr, FALSE);
        return result;
    }
    // Let the native window update its value, focus, and accessibility state first.
    const LRESULT result = DefSubclassProc(window, msg, wp, lp);
    if (role == Role::Progress && (msg == PBM_SETPOS || msg == PBM_DELTAPOS || msg == PBM_STEPIT ||
        msg == PBM_SETRANGE32 || msg == PBM_SETRANGE)) {
        SyncProgress(window, *reinterpret_cast<Progress*>(data));
    }
    if (msg == WM_SETTEXT || msg == WM_SETFONT || msg == WM_ENABLE || msg == BM_SETCHECK ||
        msg == BM_SETSTATE || msg == WM_SETFOCUS || msg == WM_KILLFOCUS ||
        msg == WM_MOUSEMOVE || msg == WM_MOUSELEAVE || msg == WM_UPDATEUISTATE) {
        InvalidateRect(window, nullptr, FALSE);
    }
    return result;
}

void SetRole(HWND window, Role role, DWORD_PTR data) {
    if (role == Role::Shell || role == Role::Page) {
        SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) | WS_CLIPCHILDREN);
        SetWindowSubclass(window, SurfaceSubclass, static_cast<UINT_PTR>(role), data);
        return;
    }
    // Footer controls are reused between pages, so replace their last paint role.
    for (RoleName entry : roles) {
        RemoveWindowSubclass(window, PaintSubclass, static_cast<UINT_PTR>(entry.role));
    }
    if (role == Role::Progress) {
        auto* progress = new (std::nothrow) Progress{reinterpret_cast<HWND>(data)};
        if (!progress) return;
        if (!SetWindowSubclass(window, PaintSubclass, static_cast<UINT_PTR>(role), reinterpret_cast<DWORD_PTR>(progress))) {
            delete progress;
            return;
        }
        SyncProgress(window, *progress);
    } else {
        SetWindowSubclass(window, PaintSubclass, static_cast<UINT_PTR>(role), data);
    }
    if (role == Role::Details) {
        SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) | WS_TABSTOP);
    }
    if (role == Role::Edit || role == Role::Log) {
        SetWindowLongW(window, GWL_EXSTYLE, GetWindowLongW(window, GWL_EXSTYLE) & ~WS_EX_CLIENTEDGE);
        SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) & ~WS_BORDER);
        SetWindowTheme(window, L"", L"");
        SetWindowPos(window, nullptr, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        if (role == Role::Log) {
            ListView_SetExtendedListViewStyleEx(window, LVS_EX_DOUBLEBUFFER, LVS_EX_DOUBLEBUFFER);
            if (!HighContrast()) {
                ListView_SetBkColor(window, inset);
                ListView_SetTextBkColor(window, inset);
                ListView_SetTextColor(window, muted);
            }
        }
    }
    InvalidateRect(window, nullptr, FALSE);
}
} // namespace

extern "C" void __cdecl CcbBindInstaller(HWND, int, wchar_t*, void*, const NsisPluginContext* context) {
    installerFlags = context->flags;
}

extern "C" BOOL WINAPI CcbInit(HWND window, int width, int height, int rail) {
    const UINT dpi = GetDpiForWindow(window);
    if (dpi == 0 || HighContrast()) return FALSE;
    RECT bounds{0, 0, Dips(window, width), Dips(window, height)};
    if (!AdjustWindowRectExForDpi(&bounds, GetWindowLongW(window, GWL_STYLE), FALSE,
        GetWindowLongW(window, GWL_EXSTYLE), dpi)) return FALSE;
    MONITORINFO monitor{sizeof(monitor)};
    if (!GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor)) return FALSE;
    const int w = bounds.right - bounds.left;
    const int h = bounds.bottom - bounds.top;
    const int freeWidth = monitor.rcWork.right - monitor.rcWork.left - w;
    const int freeHeight = monitor.rcWork.bottom - monitor.rcWork.top - h;
    if (freeWidth < 0 || freeHeight < 0) return FALSE;
    GdiplusStartupInput input;
    if (GdiplusStartup(&graphicsToken, &input, nullptr) != Ok) return FALSE;
    bufferedPaint = SUCCEEDED(BufferedPaintInit());
    railWidth = rail;
    SetWindowPos(window, nullptr, monitor.rcWork.left + freeWidth / 2, monitor.rcWork.top + freeHeight / 2,
        w, h, SWP_NOACTIVATE | SWP_NOZORDER);
    SetRole(window, Role::Shell, 0);
    const COLORREF caption = RGB(249, 251, 254);
    DwmSetWindowAttribute(window, 34, &edge, sizeof(edge)); // DWMWA_BORDER_COLOR
    DwmSetWindowAttribute(window, 35, &caption, sizeof(caption)); // DWMWA_CAPTION_COLOR
    DwmSetWindowAttribute(window, 36, &muted, sizeof(muted)); // DWMWA_TEXT_COLOR
    return TRUE;
}

extern "C" void WINAPI CcbPlace(HWND window, int x, int y, int width, int height) {
    MoveWindow(window, Dips(window, x), Dips(window, y), Dips(window, width), Dips(window, height), TRUE);
}

extern "C" void WINAPI CcbStyle(HWND window, const wchar_t* name, DWORD_PTR data) {
    for (RoleName entry : roles) {
        if (lstrcmpW(name, entry.name) == 0) {
            SetRole(window, entry.role, data);
            return;
        }
    }
}

extern "C" void WINAPI CcbFont(HWND window, const wchar_t* name) {
    if (!window || GetWindowSubclass(window, FontSubclass, 0, nullptr)) return;
    for (const InstallerFontStyle& style : fontStyles) {
        if (lstrcmpW(name, style.name) != 0) continue;
        auto* font = new (std::nothrow) ControlFont{style};
        if (!font) return;
        if (!SetWindowSubclass(window, FontSubclass, 0, reinterpret_cast<DWORD_PTR>(font))) {
            delete font;
            return;
        }
        ScaleControlFont(window, *font);
        return;
    }
}

extern "C" void WINAPI CcbDirectory(HWND window, HWND warning, HWND note, HWND shortcut) {
    if (GetWindowLongW(GetDlgItem(window, directoryEditId), GWL_STYLE) & ES_READONLY) {
        SetWindowSubclass(GetParent(window), DirectoryActivationSubclass, 0, reinterpret_cast<DWORD_PTR>(window));
    }
    if (!warning) return;
    auto* card = new (std::nothrow) DirectoryCard{warning, note, shortcut};
    if (!card) return;
    if (!SetWindowSubclass(window, SurfaceSubclass, static_cast<UINT_PTR>(Role::Directory), reinterpret_cast<DWORD_PTR>(card))) {
        delete card;
        return;
    }
    SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) | WS_CLIPCHILDREN);
    RefreshDirectoryCard(window, *card);
}

extern "C" void WINAPI CcbClose(HWND button, HWND back, const wchar_t* caption) {
    lstrcpynW(closeCaption, caption, ARRAYSIZE(closeCaption));
    // The completed page rewrites IDCANCEL after the InstFiles leave callback.
    PostMessageW(button, closeMessage, 0, reinterpret_cast<LPARAM>(back));
}

extern "C" void WINAPI CcbShutdown() {
    if (bufferedPaint) BufferedPaintUnInit();
    if (graphicsToken) GdiplusShutdown(graphicsToken);
}
