module

private def increase (value : Nat) : Nat := value + 5
public def UserPackage.number : Nat := increase 37
