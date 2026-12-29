#![windows_subsystem = "windows"]

mod browser;
mod desktop;
mod endpoint;
mod layout;
mod placement;
mod tabs;

fn main() {
    desktop::run();
}
