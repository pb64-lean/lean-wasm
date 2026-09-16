module

/- A misleading comment must not create a dependency cycle:
import UserPackage
-/
public import UserPackage.«數值»
public import /- Nested /- header -/ comment -/ UserPackage.«有 空格»

public def UserPackage.message : String := s!"使用者 λ 🦀 {UserPackage.number}"
