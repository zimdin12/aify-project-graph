pub trait Shape {
    fn area(&self) -> f64;
    fn describe(&self) -> String {
        format!("shape of {}", self.area())
    }
}

pub struct Circle {
    pub r: f64,
}

impl Circle {
    pub fn new(r: f64) -> Self {
        Circle { r }
    }

    pub fn unit() -> Self {
        Self::new(1.0)
    }
}

impl Shape for Circle {
    fn area(&self) -> f64 {
        3.14 * self.r * self.r
    }
}

pub struct Wrapper<T> {
    pub inner: T,
}

impl<T: Shape> Shape for Wrapper<T> {
    fn area(&self) -> f64 {
        self.inner.area()
    }
}

pub struct Renderer;

impl Renderer {
    pub fn new() -> Self {
        Renderer
    }

    pub fn draw(&self, total: f64) {
        let _ = total;
    }
}

pub fn total_of(values: &[f64]) -> f64 {
    values.iter().sum()
}

pub trait Describe {
    fn label(&self) -> String;
}

impl<T: Shape> Describe for T {
    fn label(&self) -> String {
        String::from("shape")
    }
}
