//! Where the window opens: where it was, if that is still on a screen. All in points, as the system counts.

use serde::{Deserialize, Serialize};

pub const DEFAULT_SIZE: (f64, f64) = (1160.0, 760.0);
/// The screens are made for this and more.
pub const MIN_SIZE: (f64, f64) = (760.0, 520.0);
/// The row on top that moves the window. This much of it must be in reach to call it "on this screen".
const TITLE_BAR: f64 = 50.0;
const IN_REACH: f64 = 80.0;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct Place {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// `screens` are the parts without menu bar and Dock, the main one first.
pub fn fit(was: Option<Place>, screens: &[Place]) -> Place {
    let was = was.filter(|was| {
        [was.x, was.y, was.width, was.height]
            .iter()
            .all(|number| number.is_finite())
    });
    let shared = |was: &Place, screen: &Place| {
        let length = |a: f64, a_len: f64, b: f64, b_len: f64| (a + a_len).min(b + b_len) - a.max(b);
        let height = length(was.y, TITLE_BAR, screen.y, screen.height);
        if height > 0.0 {
            length(was.x, was.width, screen.x, screen.width)
        } else {
            0.0
        }
    };
    let home = was.and_then(|was| {
        let best = screens
            .iter()
            .max_by(|a, b| shared(&was, a).total_cmp(&shared(&was, b)))?;
        (shared(&was, best) >= IN_REACH).then_some((was, *best))
    });
    if let Some((was, screen)) = home {
        let (width, height) = size_on((was.width, was.height), &screen);
        return Place {
            x: was.x.clamp(screen.x, screen.x + screen.width - width),
            y: was.y.clamp(screen.y, screen.y + screen.height - height),
            width,
            height,
        };
    }
    let wanted = was.map_or(DEFAULT_SIZE, |was| (was.width, was.height));
    let Some(screen) = screens.first() else {
        return Place {
            x: 0.0,
            y: 0.0,
            width: DEFAULT_SIZE.0,
            height: DEFAULT_SIZE.1,
        };
    };
    let (width, height) = size_on(wanted, screen);
    Place {
        x: screen.x + ((screen.width - width) / 2.0).round(),
        y: screen.y + ((screen.height - height) / 2.0).round(),
        width,
        height,
    }
}

fn size_on((width, height): (f64, f64), screen: &Place) -> (f64, f64) {
    let side = |wanted: f64, min: f64, max: f64| wanted.max(min).min(max);
    (
        side(width, MIN_SIZE.0, screen.width),
        side(height, MIN_SIZE.1, screen.height),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn place(x: f64, y: f64, width: f64, height: f64) -> Place {
        Place { x, y, width, height }
    }
    const MAIN: Place = place(0.0, 25.0, 1440.0, 815.0);
    const LEFT: Place = place(-1920.0, -100.0, 1920.0, 1080.0);

    #[test]
    fn opens_where_it_was() {
        for was in [place(100.0, 60.0, 1000.0, 700.0), MAIN] {
            assert_eq!(fit(Some(was), &[MAIN]), was);
        }
        let was = place(-1500.0, 0.0, 1000.0, 700.0);
        assert_eq!(fit(Some(was), &[MAIN, LEFT]), was);
    }

    #[test]
    fn opens_in_the_middle_the_first_time() {
        assert_eq!(fit(None, &[MAIN, LEFT]), place(140.0, 53.0, 1160.0, 760.0));
        assert_eq!(
            fit(None, &[place(0.0, 0.0, 1024.0, 700.0)]),
            place(0.0, 0.0, 1024.0, 700.0)
        );
    }

    #[test]
    fn comes_back_if_its_screen_is_gone() {
        let was = place(-1500.0, 0.0, 1000.0, 700.0);
        assert_eq!(fit(Some(was), &[MAIN]), place(220.0, 83.0, 1000.0, 700.0));
        for lost in [
            place(1439.0, 60.0, 1000.0, 700.0),
            place(100.0, 5000.0, 1000.0, 700.0),
            place(100.0, -800.0, 1000.0, 700.0),
            place(f64::NAN, 60.0, 1000.0, 700.0),
            place(100.0, 60.0, f64::INFINITY, 700.0),
        ] {
            let now = fit(Some(lost), &[MAIN]);
            assert!(
                now.x >= MAIN.x && now.x + now.width <= MAIN.x + MAIN.width,
                "{lost:?} {now:?}"
            );
            assert!(
                now.y >= MAIN.y && now.y + now.height <= MAIN.y + MAIN.height,
                "{lost:?} {now:?}"
            );
        }
    }

    #[test]
    fn fits_a_smaller_screen_and_never_gets_too_small() {
        assert_eq!(fit(Some(place(200.0, 100.0, 3000.0, 2000.0)), &[MAIN]), MAIN);
        assert_eq!(
            fit(Some(place(1300.0, 100.0, 900.0, 700.0)), &[MAIN]),
            place(540.0, 100.0, 900.0, 700.0)
        );
        let now = fit(Some(place(10.0, 30.0, 1.0, -5.0)), &[MAIN]);
        assert_eq!((now.width, now.height), MIN_SIZE);
    }
}
