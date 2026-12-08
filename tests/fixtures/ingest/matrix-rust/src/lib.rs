mod extra;
mod render;
mod shapes;
mod util;

use crate::render::Canvas;
use crate::shapes::{Circle, Shape};
use crate::shapes::Renderer as R;

pub fn draw_all(shapes: &[Box<dyn Shape>]) -> f64 {
    let c = Circle::new(2.0);
    let renderer = R::new();
    let mut total = c.area();
    for s in shapes {
        total += s.area();
    }
    renderer.draw(total);
    total
}

pub fn unit_area() -> f64 {
    shapes::Circle::unit().area()
}

pub fn paint() -> f64 {
    let _canvas = Canvas::new();
    R::clear(&R::new());
    util::total_of(&[1.0, 2.0])
}
