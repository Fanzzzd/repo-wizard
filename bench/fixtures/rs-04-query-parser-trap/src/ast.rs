#[derive(Debug, PartialEq)]
pub enum Expr {
    Eq(String, String),
}

#[derive(Debug, PartialEq)]
pub enum ParseError {
    InvalidOperator,
    MissingValue,
}
