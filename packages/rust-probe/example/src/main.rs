use xunji_probe::trace;

#[trace]
fn load(platform: &str) -> Vec<i32> {
    if platform == "BUFF" {
        vec![12, 30, 18]
    } else {
        vec![13, 31, 19]
    }
}

#[trace]
fn summarize(platform: &str) -> i32 {
    load(platform).iter().sum()
}

struct OrderService;

impl OrderService {
    #[trace]
    fn list(&self, platform: &str) -> i32 {
        summarize(platform)
    }
}

fn main() {
    xunji_probe::hello();
    let service = OrderService;
    println!("{}", service.list("BUFF"));
    xunji_probe::flush();
}
