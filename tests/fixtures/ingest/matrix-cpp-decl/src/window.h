#pragma once
struct SDL_Window;
struct WindowConfig { int w; };
class Window {
public:
    Window() = default;
    Window(SDL_Window* handle, WindowConfig config) noexcept;
    Window(const Window&) = delete;
    Window(Window&& other) noexcept;
    explicit Window(int width);
    void resize(int w) noexcept;
    void dock();
    void inlineOnly(int v) { (void)v; }
    ~Window() noexcept;
};
class Panel : public Window {
public:
    void dock();
    void scale(int f);
    void scale(double f);
    void present();
    void rotate();
    void tilt(int a);
    void tilt(double a);
    void pan(double dx);
    void setup(const WindowConfig& config);
};
class Logger {
public:
    void present();
    void rotate();
};
