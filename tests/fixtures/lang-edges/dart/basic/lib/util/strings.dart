extension Slug on String {
  String slug() => toLowerCase().replaceAll(' ', '-');
}
