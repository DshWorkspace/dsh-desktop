#![windows_subsystem = "windows"]

mod browser;
mod desktop;
mod endpoint;
mod placement;

fn main() {
    desktop::run();
}
