#include "window.h"
Window::Window(SDL_Window* handle, WindowConfig config) noexcept { (void)handle; (void)config; }
Window::Window(Window&& other) noexcept { (void)other; }
Window::Window(int width) { (void)width; }
Window::~Window() noexcept {}
void Window::resize(int w) noexcept { (void)w; }
void Window::dock() {}
void Panel::dock() {}
void Panel::scale(int f) { (void)f; }
void Panel::present() {}
void Panel::tilt(int a) { (void)a; }
void Panel::pan(const double dx) { (void)dx; }
void Panel::setup(const WindowConfig& /*config*/) {}
