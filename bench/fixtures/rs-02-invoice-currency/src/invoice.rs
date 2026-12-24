use crate::{money::Money, tax::TaxRule};

#[derive(Debug, Clone, PartialEq)]
pub struct InvoiceLine {
    pub unit: i64,
    pub quantity: u32,
}

impl InvoiceLine {
    pub fn extended(&self) -> Money {
        Money::new(self.unit * i64::from(self.quantity))
    }
}

pub fn total(lines: &[InvoiceLine], rule: TaxRule) -> Money {
    let net = lines.iter().map(|line| line.extended().cents).sum::<i64>();
    let tax = rule.tax(Money::new(net));
    Money::new(net + tax.cents)
}
