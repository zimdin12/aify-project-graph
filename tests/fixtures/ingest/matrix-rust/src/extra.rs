use crate::shapes::{Renderer, Shape};

impl Renderer {
    pub fn clear(&self) {}
}

impl Shape for Renderer {
    fn area(&self) -> f64 {
        0.0
    }
}
