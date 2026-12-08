#include "window.h"
class App {
public:
    Window* m_window;
    Window m_value;
    Panel* m_panel;
    void viaPointer() { m_window->resize(3); }
    void viaObject() { m_value.resize(4); }
    void viaInline() { m_window->inlineOnly(5); }
    void twoClasses() { m_panel->dock(); }
    Logger* m_logger;
    void viaOtherClass() { m_logger->present(); }
    void noDefinition() { m_logger->rotate(); }
    void tiltInt() { m_panel->tilt(3); }
    void tiltDouble() { m_panel->tilt(2.5); }
    void viaConstParam() { m_panel->pan(1.0); }
    void viaCommentedName() { m_panel->setup(WindowConfig{}); }
};
