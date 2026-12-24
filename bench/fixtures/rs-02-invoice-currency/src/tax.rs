use crate::money::Money;

#[derive(Debug, Clone, Copy)]
pub struct TaxRule {
    pub basis_points: u32,
}

impl TaxRule {
    pub fn tax(&self, net: Money) -> Money {
        Money::new(net.cents * self.basis_points as i64 / 10000)
    }

    pub fn exempt() -> Self {
        Self { basis_points: 0 }
    }
}
