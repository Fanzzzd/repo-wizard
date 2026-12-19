use crate::ast::{Expr, ParseError};

pub fn parse(text: &str) -> Result<Expr, ParseError> {
    let (left, right) =
        text.split_once('=').ok_or(ParseError::InvalidOperator)?;
    let value = right.trim();
    if value.is_empty() {
        return Err(ParseError::MissingValue);
    }
    Ok(Expr::Eq(left.trim().into(), value.into()))
}
