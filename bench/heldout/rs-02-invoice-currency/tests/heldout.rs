use invoice_currency::{
    formatter::{display, receipt},
    invoice::{total, InvoiceLine},
    money::Money,
    tax::TaxRule,
};

fn line(minor: i64, currency: &str, quantity: u32) -> InvoiceLine {
    InvoiceLine {
        unit: Money::new(minor, currency),
        quantity,
    }
}

#[test]
fn grouped_tax() {
    let rule = TaxRule { basis_points: 5000 };
    assert_eq!(
        total(&[line(1, "EUR", 1), line(1, "EUR", 1)], rule, "EUR"),
        Ok(Money::new(3, "EUR"))
    );
    assert_eq!(
        total(&[line(-3, "EUR", 3), line(2, "EUR", 2)], rule, "EUR"),
        Ok(Money::new(-8, "EUR"))
    );
    assert_eq!(total(&[], rule, "KWD"), Ok(Money::new(0, "KWD")));
    assert_eq!(
        total(&[line(5, "USD", 1), line(0, "EUR", 0)], rule, "USD"),
        Err("currency mismatch")
    );
    assert_eq!(receipt(&[line(1, "JPY", 4)], rule), "currency mismatch");
    assert_eq!(receipt(&[line(25, "USD", 2)], rule), "USD 0.75");
}

#[test]
fn precision() {
    let rule = TaxRule { basis_points: 1250 };
    for (n, tax) in [
        (3, 0),
        (4, 1),
        (-3, 0),
        (-4, -1),
        (12, 2),
        (-13, -2),
        (8_000_000_000_000_000_000, 1_000_000_000_000_000_000),
    ] {
        let input = Money::new(n, "JPY");
        let value: Money = rule.tax(&input);
        assert_eq!(value.minor, tax);
        assert_eq!(value.currency, "JPY");
    }
}

#[test]
fn print() {
    for (code, n, want) in [
        ("JPY", -12, "JPY -12"),
        ("KWD", 3, "KWD 0.003"),
        ("KWD", -42123, "KWD -42.123"),
        ("EUR", -1, "EUR -0.01"),
        ("USD", 0, "USD 0.00"),
        ("CAD", i64::MIN, "CAD -92233720368547758.08"),
    ] {
        assert_eq!(
            display(&Money {
                minor: n,
                currency: code.into()
            }),
            want
        );
    }
}
