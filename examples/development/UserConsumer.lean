module

public import UserPackage

public def UserConsumer.answer : Nat := UserPackage.answer + 1
public def UserConsumer.message : String := UserPackage.message
